/**
 * Session runtime kernel: all mechanisms shared by the two facades.
 *
 * Three things (also why it exists):
 * ① `whenIdle()` is not a success signal—the outcome is decided only by the `reason` of `turn/end`;
 * ② `agents.create()` does not automatically mount an agent preset—without it the global layer is empty;
 * ③ none of the parameters `agents.resume()` needs exist in the session log—they must come from the ledger.
 *
 * This file **imports no sibling module** (except types): it is the pure kernel.
 *
 * @module dsh-magica-agent-dsh/sessions/core
 */

import { randomUUID } from 'node:crypto'

import {
  asMessageId,
  asSessionId,
  effectOf,
  serviceOf,
  type DshAgentHandleLike,
  type DshAgentLike,
  type DshAgentOptions,
  type DshAgentPresetsLike,
  type DshAgentRegistryLike,
  type DshAgentSetup,
  type DshAgentSetupCommit,
  type DshApprovalPolicy,
  type DshCancelCause,
  type DshContextLike,
  type DshPermissionPresetsLike,
  type DshSandboxMode,
  type DshSessionEvent,
  type DshSessionLike,
  type DshTurnEndReason,
  type DshUserMessageLike,
  type SessionIdLike,
} from '../shared/dsh.ts'
import { WATERFALL_TAKEOVER } from '../shared/interaction.ts'
import type { SessionRecord } from './store.ts'

/** The 7 outcomes in 0.2 (`0.1.6` had only 6, missing `forked`). */
export const TURN_END_KINDS = [
  'completed',
  'aborted',
  'blocked',
  'error',
  'max-tokens',
  'interrupted',
  'forked',
] as const

type TurnEndKind = (typeof TURN_END_KINDS)[number]

/** Compile-time bidirectional assertion: adding/removing a kind in dsh errors here instead of silently drifting at runtime. */
type KindsMatchDsh = DshTurnEndReason['kind'] extends TurnEndKind
  ? TurnEndKind extends DshTurnEndReason['kind']
    ? true
    : never
  : never
const _assertKindsMatchDsh: KindsMatchDsh = true
void _assertKindsMatchDsh

/**
 * The three valid sandbox modes (the full set of dsh `SandboxMode`).
 *
 * Why enumerate at runtime: `applyPermission`'s `name` comes from a caller string (possibly from HTTP /
 * configuration), and dsh's `session.append('sandbox/mode', …)` only accepts branded union members.
 * The compile-time assertion below keeps this array always consistent with dsh's union.
 */
export const SANDBOX_MODES = [
  'read-only',
  'workspace-write',
  'danger-full-access',
] as const satisfies readonly DshSandboxMode[]

type MissingSandboxMode = Exclude<DshSandboxMode, (typeof SANDBOX_MODES)[number]>
const _assertAllSandboxModes: MissingSandboxMode extends never ? true : never = true
void _assertAllSandboxModes

/** Only `completed` counts as completed; `undefined` (no `turn/end` observed) also counts as incomplete. */
export function isTurnCompleted(reason: DshTurnEndReason | undefined): boolean {
  return reason?.kind === 'completed'
}

/** Normalize any outcome into an English phrase (localization is left to the caller). */
export function describeTurnEnd(reason: DshTurnEndReason | undefined): string {
  if (reason === undefined) return 'no turn/end observed'
  switch (reason.kind) {
    case 'completed':
      return 'completed'
    case 'aborted':
      return `aborted (${reason.reason.kind})`
    case 'blocked':
      return 'blocked'
    case 'error': {
      // dsh provides a structured `LlmFailure`; historical data missing `message` must still be readable
      const message = typeof reason.error.message === 'string' && reason.error.message !== ''
        ? reason.error.message
        : 'unknown'
      return `error: ${message}`
    }
    case 'max-tokens':
      return 'output truncated (max-tokens)'
    case 'interrupted':
      return 'interrupted (crash recovery)'
    case 'forked':
      return 'forked (fork seed)'
    default:
      // Theoretically unreachable (the union is exhaustive); unknown kinds in historical logs must still yield a word
      return String((reason as { kind?: unknown }).kind)
  }
}

/** History record for one approval. */
export interface ApprovalRecord {
  toolName: string
  callId?: string
  reason?: string
  outcome: string
  since: number
  waitedMs: number
}

/** Run state (shared by the facades and the kernel). */
export interface SessionRunState {
  running: boolean
  messages: string[]
  done: boolean
  error: string | null
  errorCode?: ResumeFailure
  turnEnds: DshTurnEndReason[]
  outcome?: TurnEndKind
  externallyDisposed: boolean
  ledgerWriteFailed?: boolean
  disposed: boolean
  approvals: ApprovalRecord[]
  approvalPolicy?: 'ask' | 'never'
  sandboxMode?: string
  planMode?: boolean
}

/** Consumer hooks (exceptions are swallowed and logged). */
export interface ObserverHooks {
  onText?: (text: string) => void
  onTurnEnd?: (reason: DshTurnEndReason, turn: number) => void
  onToolCall?: (callId: string, toolName: string, args: string) => void
  onToolResult?: (callId: string) => void
  onDisposed?: () => void
}

/** Settlement of one turn. */
export interface TurnSettlement {
  reason?: DshTurnEndReason
  kind?: TurnEndKind
  completed: boolean
  texts: string[]
  externallyDisposed: boolean
  timedOut?: boolean
}

/** Empty run state (`running` starts as `true`). */
export function emptyRunState(): SessionRunState {
  return {
    running: true,
    messages: [],
    done: false,
    error: null,
    turnEnds: [],
    approvals: [],
    externallyDisposed: false,
    disposed: false,
  }
}

/** Deep copy of the state (optional keys **do not appear** when `undefined`). */
export function snapshotRunState(state: SessionRunState): Omit<SessionRunState, 'approvals'> & {
  approvals: ApprovalRecord[]
} {
  return {
    running: state.running,
    messages: state.messages.slice(),
    done: state.done,
    error: state.error,
    turnEnds: state.turnEnds.slice(),
    externallyDisposed: state.externallyDisposed,
    disposed: state.disposed,
    approvals: state.approvals.map((entry) => ({ ...entry })),
    ...(state.errorCode !== undefined ? { errorCode: state.errorCode } : {}),
    ...(state.outcome !== undefined ? { outcome: state.outcome } : {}),
    ...(state.ledgerWriteFailed !== undefined ? { ledgerWriteFailed: state.ledgerWriteFailed } : {}),
    ...(state.approvalPolicy !== undefined ? { approvalPolicy: state.approvalPolicy } : {}),
    ...(state.sandboxMode !== undefined ? { sandboxMode: state.sandboxMode } : {}),
    ...(state.planMode !== undefined ? { planMode: state.planMode } : {}),
  }
}

/**
 * Release the session's accumulated output held by the handle (the handle is still referenced downstream, and its closure holds the whole session's strings).
 * Does not clear `outcome` / `error`: callers still need them to judge success/failure.
 */
export function releaseRunState(state: SessionRunState): void {
  state.running = false
  state.done = true
  state.disposed = true
  state.messages.length = 0
  state.turnEnds.length = 0
  state.approvals.length = 0
}

let messageSeq = 0

/** Mint a message id (local monotonic counter + time + random; no dsh brand function import). */
export function mintMessageId(): string {
  messageSeq += 1
  return `magica-msg-${Date.now().toString(36)}-${messageSeq.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`
}

/** Character set allowed by the custom session id minter (stricter than the filename regex: no dots). */
export const SESSION_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/

/** Mint a standard dsh session id (UUID; same convention as dsh ACP / Web new sessions).
 *
 * `prefix` is kept only for compatibility with old callers; the standard dsh session id shape is
 * `session-<uuid>`, no longer a self-invented `magica-...` prefix, so the ledger, workspace
 * attachments, and GUI session list stay consistent.
 */
export function mintSessionId(_prefix: string): string {
  return `session-${randomUUID()}`
}

/** The session id brand minter lives in `shared/dsh.ts` (re-exported here to keep the public API unchanged). */
export { asSessionId }

/** Plain user message (`string[]` → multiple blocks in the same message). */
export function buildUserMessage(text: string | string[]): DshUserMessageLike {
  const blocks = Array.isArray(text) ? text : [text]
  return {
    id: asMessageId(mintMessageId()),
    role: 'user',
    content: blocks.map((item): { type: 'text'; text: string } => ({ type: 'text', text: item })),
    source: { kind: 'user' },
  }
}

/** Default source kind for unnamed plugin contexts (0.2's v4 session format rejects `kind: 'plugin'`). */
export const DEFAULT_CONTEXT_KIND = 'spellbook-context'

/** Content form of a context message (the three forms this SDK actually uses from dsh `ContextForm`). */
export type PluginContextForm = 'snapshot' | 'instructions' | 'notice'

/** Shape options for a single context message. */
export interface PluginContextOptions {
  /** Defaults to `snapshot` (named sections go in `sections`). */
  readonly form?: PluginContextForm
  /** Required for `notice`: a one-line description for the collapsed row. */
  readonly summary?: string
}

/**
 * Plugin context message.
 *
 * ⚠️ 0.2 breaking change: session format v4 requires user messages to carry a **producer-owned**
 * `source.kind` and **explicitly rejects** `kind: 'plugin'`
 * (`packages/session/session-format-v3-to-v4/src/message-sources.ts`:
 * `refuses retired plugin wrappers`). So we always send a named kind:
 * - `section` given → use the section name as the kind (shown in the GUI context row, e.g. `lattice-rules`);
 * - not given → use {@link DEFAULT_CONTEXT_KIND}.
 *
 * `form` decides how consumers display the content: `snapshot` carries `sections`, `instructions`
 * are pure instructions, `notice` must carry a one-line `summary`. V4 sources no longer write the
 * retired `plugin` field; producer identity is expressed by `kind`.
 *
 * @param plugin - Producer name, only for errors/diagnostics; never enters the message source.
 */
export function buildPluginMessage(
  plugin: string,
  text: string,
  section?: string,
  options: PluginContextOptions = {},
): DshUserMessageLike {
  const kind = section === undefined || section === '' ? DEFAULT_CONTEXT_KIND : section
  if (kind === 'plugin') {
    throw new Error(
      `context section must not be 'plugin' (producer ${plugin}): dsh session format v4 rejects the retired plugin source kind`,
    )
  }
  const form = options.form ?? 'snapshot'
  if (form === 'notice') {
    const summary = options.summary?.trim()
    if (summary === undefined || summary === '') {
      throw new Error(`context '${kind}' uses form 'notice' but has no summary`)
    }
    return {
      id: asMessageId(mintMessageId()),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind, form, summary },
    }
  }
  if (form === 'instructions') {
    return {
      id: asMessageId(mintMessageId()),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind, form },
    }
  }
  return {
    id: asMessageId(mintMessageId()),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind,
      form: 'snapshot',
      sections: [{ name: kind, text }],
    },
  }
}

/** Plugin context entry. */
export interface PluginContextEntryObject {
  readonly name: string
  readonly text: string
  readonly form?: PluginContextForm
  readonly summary?: string
}

export type PluginContextEntry = string | PluginContextEntryObject

/** Normalize plugin context entries (empty strings / non-objects / missing text are silently dropped). */
export function toContextEntries(
  value: PluginContextEntry | readonly PluginContextEntry[] | undefined,
): Array<{ name?: string; text: string; form?: PluginContextForm; summary?: string }> {
  if (value === undefined) return []
  const list = Array.isArray(value) ? value : [value as PluginContextEntry]
  const out: Array<{ name?: string; text: string; form?: PluginContextForm; summary?: string }> = []
  for (const item of list) {
    if (typeof item === 'string') {
      if (item !== '') out.push({ text: item })
      continue
    }
    if (typeof item !== 'object' || item === null) continue
    const text = item.text
    if (typeof text !== 'string' || text === '') continue
    const name = item.name
    const form = item.form === 'snapshot' || item.form === 'instructions' || item.form === 'notice'
      ? item.form
      : undefined
    const summary = typeof item.summary === 'string' && item.summary !== '' ? item.summary : undefined
    out.push({
      ...(typeof name === 'string' && name !== '' ? { name } : {}),
      text,
      ...(form === undefined ? {} : { form }),
      ...(summary === undefined ? {} : { summary }),
    })
  }
  return out
}

/** Plugin context entries → message list. */
export function toMessages(
  plugin: string,
  value: PluginContextEntry | readonly PluginContextEntry[] | undefined,
): DshUserMessageLike[] {
  return toContextEntries(value).map((entry) => {
    const options: PluginContextOptions = {
      ...(entry.form === undefined ? {} : { form: entry.form }),
      ...(entry.summary === undefined ? {} : { summary: entry.summary }),
    }
    return entry.name === undefined
      ? buildPluginMessage(plugin, entry.text, undefined, options)
      : buildPluginMessage(plugin, entry.text, entry.name, options)
  })
}

/**
 * Duration text: under 1 minute say ms/seconds, avoiding `Math.round(120/60000)=0` becoming "0 minutes".
 * @param ms - Milliseconds.
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  if (ms < 60_000) {
    const seconds = ms / 1000
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} 秒`
  }
  return `${Math.round(ms / 60_000)} 分钟`
}

/** Resolved model route (counts only when both provider/model are non-empty). */
export interface ResolvedModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/**
 * Get dsh's default model selection.
 *
 * `agentDefaultModel` is a **pull-based** service (`currentSelection()`): dsh's own entry points
 * (web / headless) query it when creating an agent and fill `agentOptions`. If the library does not
 * query it, the agent has no model route, and the first turn explodes during system-prompt assembly
 * with `prompt variable "{{model}}" has no value`.
 */
export function resolveDefaultModel(ctx: unknown): ResolvedModel | undefined {
  const service = serviceOf<{ currentSelection?: () => unknown }>(ctx, 'agentDefaultModel')
  if (service === undefined || typeof service.currentSelection !== 'function') return undefined
  try {
    const raw = service.currentSelection()
    if (typeof raw !== 'object' || raw === null) return undefined
    const candidate = raw as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof candidate.provider !== 'string' || candidate.provider === '') return undefined
    if (typeof candidate.model !== 'string' || candidate.model === '') return undefined
    const resolved: ResolvedModel = { provider: candidate.provider, model: candidate.model }
    if (candidate.reasoningEffort !== undefined && candidate.reasoningEffort !== null) {
      resolved.reasoningEffort = String(candidate.reasoningEffort)
    }
    return resolved
  } catch {
    return undefined
  }
}

/**
 * Pick a model: explicit caller value → ledger → dsh default. Throw a readable error if none (before creating the agent).
 * @param ctx - Host context.
 * @param explicit - Model from the caller.
 * @param record - Ledger record (resume reuses the original route).
 */
export function pickModel(
  ctx: unknown,
  explicit: ResolvedModel | undefined,
  record: SessionRecord | undefined,
): ResolvedModel {
  if (explicit !== undefined && explicit.provider !== '' && explicit.model !== '') return explicit
  if (record?.model !== undefined && record.model.provider !== '' && record.model.model !== '') {
    return {
      provider: record.model.provider,
      model: record.model.model,
      ...(record.model.reasoningEffort !== undefined ? { reasoningEffort: record.model.reasoningEffort } : {}),
    }
  }
  const fallback = resolveDefaultModel(ctx)
  if (fallback !== undefined) return fallback
  throw new Error(
    'no model route: pass `model: { provider, model }` or configure the agentDefaultModel service '
      + '(dsh-agent-default-model) in this composition',
  )
}

/** Get the `agents` service and validate its shape (a hard requirement at call time, so throw a readable error). */
export function resolveAgents(ctx: unknown): DshAgentRegistryLike {
  const agents = serviceOf<DshAgentRegistryLike>(ctx, 'agents')
  if (agents === undefined || typeof agents.create !== 'function') {
    throw new Error(
      'session helper requires ctx.agents — declare inject: ["agents"] in the referencing plugin',
    )
  }
  return agents
}

/** Get an optional service and validate its shape. */
export function resolveAgentPresets(ctx: unknown): DshAgentPresetsLike | undefined {
  const presets = serviceOf<DshAgentPresetsLike>(ctx, 'agentPresets')
  if (presets === undefined || typeof presets.mount !== 'function') return undefined
  return presets
}

/** Resolve the **concrete id** of the default preset (`meta.agentPreset` is a creation parameter, so it must be known before creation). */
export async function resolveAgentPresetId(
  ctx: unknown,
  requested?: string | undefined,
): Promise<string | undefined> {
  if (requested !== undefined && requested !== '') return requested
  const presets = resolveAgentPresets(ctx)
  if (presets === undefined || typeof presets.resolve !== 'function') return undefined
  try {
    return (await presets.resolve()).id
  } catch {
    return undefined
  }
}

/** Extract plain text from a session event (text blocks only; multiple blocks use `join('')`). */
export function extractAssistantText(event: DshSessionEvent): string | null {
  if (event.type !== 'assistant/message') return null
  const parts: string[] = []
  for (const block of event.data.message.content) {
    if (block.type !== 'text') continue
    parts.push(block.text)
  }
  const text = parts.join('').trim()
  return text === '' ? null : text
}

/** Outcome observer: installed on the agent scope, still explicitly comparing `session.id` (defense in depth). */
export function installObservers(
  agentCtx: unknown,
  sessionId: string,
  state: SessionRunState,
  hooks: ObserverHooks = {},
): () => void {
  const offs: Array<() => void> = []
  const openApprovals = new Map<string, { toolName: string; callId?: string; reason?: string; since: number }>()
  let disposed = false

  const log = (...parts: string[]): void => {
    const logger = serviceOf<{ warn?: (m: string) => void }>(agentCtx, 'logger')
    if (typeof logger?.warn === 'function') {
      logger.warn(parts.join(' '))
      return
    }
    try {
      process.stderr.write(`[spellbook] ${parts.join(' ')}\n`)
    } catch {
      // Cannot even write to stderr: give up
    }
  }

  const safeHook = <T>(name: string, call: (() => T) | undefined): T | undefined => {
    if (call === undefined) return undefined
    try {
      return call()
    } catch {
      log('magica-sessions: observer hook threw', name)
      return undefined
    }
  }

  const ctx = agentCtx as DshContextLike

  try {
    const off = ctx.on('session/event', (session: DshSessionLike, event: DshSessionEvent) => {
      // Disposed gate (l.md:192): events still slip through one beat after the handle is released; callbacks must not trigger user observers
      if (state.disposed) return
      if (String(session.id) !== String(sessionId)) return
      switch (event.type) {
        case 'assistant/message': {
          const text = extractAssistantText(event)
          if (text !== null) {
            state.messages.push(text)
            safeHook('onText', hooks.onText === undefined ? undefined : () => hooks.onText?.(text))
          }
          return
        }
        case 'turn/end': {
          const reason = event.data.reason
          // Do not record unknown/corrupt outcomes: otherwise `outcome` becomes undefined
          if (reason === undefined || typeof reason.kind !== 'string') return
          state.turnEnds.push(reason)
          state.outcome = reason.kind
          // Approvals are turn-enclosed: any still open at turn end is necessarily dangling
          openApprovals.clear()
          const turn = Number.isFinite(event.data.turn) ? event.data.turn : state.turnEnds.length + 1
          safeHook('onTurnEnd', hooks.onTurnEnd === undefined ? undefined : () => hooks.onTurnEnd?.(reason, turn))
          return
        }
        case 'approval/asked': {
          const id = String(event.data.id ?? '')
          if (id === '') return
          const entry: { toolName: string; callId?: string; reason?: string; since: number } = {
            toolName: event.data.toolName ?? '',
            since: typeof event.time === 'number' ? event.time : Date.now(),
          }
          if (event.data.callId !== undefined) entry.callId = String(event.data.callId)
          if (typeof event.data.reason === 'string') entry.reason = event.data.reason
          openApprovals.set(id, entry)
          return
        }
        case 'approval/decided': {
          const id = String(event.data.id ?? '')
          const open = openApprovals.get(id)
          if (open === undefined) return
          openApprovals.delete(id)
          const at = typeof event.time === 'number' ? event.time : Date.now()
          const record: ApprovalRecord = {
            toolName: open.toolName,
            outcome: String(event.data.outcome ?? 'unavailable'),
            since: open.since,
            waitedMs: Math.max(0, at - open.since),
          }
          if (open.callId !== undefined) record.callId = open.callId
          if (open.reason !== undefined) record.reason = open.reason
          state.approvals.push(record)
          return
        }
        case 'approval/policy': {
          const policy: DshApprovalPolicy = event.data.policy
          // Historical logs may contain invalid values: still narrow to the closed set at runtime
          if (policy === 'ask' || policy === 'never') state.approvalPolicy = policy
          return
        }
        case 'sandbox/mode': {
          const mode: DshSandboxMode = event.data.mode
          if (typeof mode === 'string') state.sandboxMode = mode
          return
        }
        case 'plan/mode': {
          const active: boolean = event.data.active
          if (typeof active === 'boolean') state.planMode = active
          return
        }
        case 'tool/call': {
          const callId = event.data.callId
          if (callId === undefined) return
          const name = event.data.name ?? ''
          const args = event.data.arguments ?? ''
          safeHook('onToolCall', hooks.onToolCall === undefined ? undefined : () => hooks.onToolCall?.(String(callId), name, args))
          return
        }
        case 'tool/result': {
          const callId = event.data.message?.source?.callId
          if (callId === undefined) return
          safeHook('onToolResult', hooks.onToolResult === undefined ? undefined : () => hooks.onToolResult?.(String(callId)))
          return
        }
        default:
          return
      }
    })
    offs.push(off)
  } catch {
    // agentCtx shape mismatch: degrade (callers can still use whenIdle for "activity at zero", but get no outcome reason)
  }

  try {
    const off = ctx.on('agent/disposed', () => {
      state.externallyDisposed = true
      safeHook('onDisposed', hooks.onDisposed)
    })
    offs.push(off)
  } catch {
    // same as above
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const off of offs) {
      try {
        off()
      } catch {
        // unregister failure does not affect the rest
      }
    }
    offs.length = 0
  }
}

/** Context delivery handle (a persistent session can push repeatedly). */
export interface ContextDeliveryHandle {
  push(entries: readonly DshUserMessageLike[]): void
  dispose(): void
}

/**
 * Append plugin contexts to the **end** of the first **entering** step's messages (delivered once).
 *
 * Why not `agent.inject()`: `inject` goes into the `next-step` queue, while the first step boundary
 * of a turn drains `next-step` and then takes 1 item from `next-turn` → the context necessarily lands
 * **before** user messages, with rules occupying the start of the session. Why `{ prepend: true }`:
 * the outermost listener appends only after `next()` returns, so it lands after every other listener's output.
 */
export function installContextDelivery(
  agentCtx: unknown,
  contexts: readonly DshUserMessageLike[],
): ContextDeliveryHandle {
  let pending = [...contexts]
  const ctx = agentCtx as DshContextLike
  let off: (() => void) | null = null
  let disposed = false

  try {
    off = ctx.on(
      'agent/pre-step',
      async (_payload, next) => {
        const decision = await next()
        if (pending.length === 0) return decision
        if (decision.kind === 'reject') return decision
        const batch = pending
        pending = []
        return { ...decision, messages: [...decision.messages, ...batch] }
      },
      { prepend: true },
    )
  } catch {
    off = null
  }

  return {
    push(entries) {
      if (disposed || entries.length === 0) return
      pending = [...pending, ...entries]
    },
    dispose() {
      if (disposed) return
      disposed = true
      try {
        off?.()
      } catch {
        // the agent scope may already be torn down
      }
    },
  }
}

/** Default permission preset (matches the dsh composition default). */
export const DEFAULT_PERMISSION_PRESET = 'workspace-write'

/** Permission name three-level fallback: caller value → dsh global default → composition default. */
export function resolvePermission(ctx: unknown, explicit?: string): string {
  if (explicit !== undefined && explicit !== '') return explicit
  const presets = serviceOf<DshPermissionPresetsLike>(ctx, 'permissionPresets')
  if (presets !== undefined) {
    try {
      const preset = presets.defaultPreset
      if (typeof preset === 'string' && preset !== '') return preset
    } catch {
      // Service already disposed or settings not registered: fall back to the composition default
    }
  }
  return DEFAULT_PERMISSION_PRESET
}

/**
 * Apply permission: prefer `permissionPresets.set()` (writes all three knobs), otherwise fall back to `sandbox/mode`.
 * `'read-only'` is a valid sandbox mode but **not a preset name**, so it necessarily takes the fallback path.
 */
export function applyPermission(
  ctx: unknown,
  session: DshSessionLike,
  name: string,
): 'preset' | 'sandbox' | 'none' {
  const presets = serviceOf<DshPermissionPresetsLike>(ctx, 'permissionPresets')
  if (presets !== undefined && typeof presets.set === 'function') {
    try {
      presets.set(session, name)
      return 'preset'
    } catch {
      // Unknown preset name / service internal error: fall back
    }
  }
  // `sandbox/mode` only accepts dsh's `SandboxMode`; do not pretend an invalid name was written
  const mode = SANDBOX_MODES.find((candidate) => candidate === name)
  if (mode === undefined) return 'none'
  try {
    session.append('sandbox/mode', { mode })
    return 'sandbox'
  } catch {
    return 'none'
  }
}

/**
 * Unified waterfall listener handling: idempotent unregister + `ctx.effect` fallback.
 *
 * `register` is a callback rather than an event name so each call site keeps dsh's augmented `Events` type checking.
 */
export function manageWaterfallListener(
  ctx: unknown,
  label: string,
  register: () => () => void,
  onUninstall?: () => void,
): () => void {
  let off: (() => void) | null = null
  let effectDisposer: (() => void) | null = null
  let uninstalled = false

  try {
    off = register()
  } catch {
    // No event bus (test mocks / non-cordis environments): do not take over
    onUninstall?.()
    return () => {}
  }

  const uninstall = (): void => {
    if (uninstalled) return
    uninstalled = true
    try {
      off?.()
    } catch {
      // already unregistered
    }
    onUninstall?.()
    // Only calling the disposer removes the registration from ctx.effect
    try {
      effectDisposer?.()
    } catch {
      // fiber already inactive
    }
  }

  effectDisposer = effectOf(ctx, () => uninstall, label)
  return uninstall
}

/** Watchdog timeout settlement (complete shape, no more bypassing with an `as` assertion). */
/**
 * Watchdog timeout settlement.
 *
 * **Must include the text already produced in this turn** (semantics of the old implementation `core.ts:778-786`):
 * the model may have said half of it and be stuck on a tool call; a timeout only means "this turn did
 * not converge", not "nothing was said". Earlier this hardcoded `texts: []`, making callers think the
 * model produced no output (D11-1 regression).
 */
function timeoutSettlement(texts: string[], externallyDisposed: boolean): TurnSettlement {
  return {
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'magica:idle-timeout' } },
    kind: 'aborted',
    completed: false,
    texts,
    externallyDisposed,
    timedOut: true,
  }
}

/** Cross-verification: `whenIdle()` only checks "activity at zero"; the outcome is the last newly added `turn/end`. */
export async function runTurnVerified(
  handle: DshAgentHandleLike,
  state: SessionRunState,
  message: DshUserMessageLike | undefined,
  alreadyDelivered = false,
  idleTimeoutMs?: number,
): Promise<TurnSettlement> {
  const turnEndCountBefore = state.turnEnds.length
  const msgCountBefore = state.messages.length

  if (!alreadyDelivered && message !== undefined) handle.agent.followup(message)

  if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), idleTimeoutMs)
      timer.unref?.()
    })
    const idle = handle.agent.whenIdle().then(() => 'idle' as const)
    const winner = await Promise.race([idle, timeout])
    if (timer !== undefined) clearTimeout(timer)
    if (winner === 'timeout') {
      try {
        handle.agent.cancel({ kind: 'hook', reason: 'magica:idle-timeout' }, { keepInbox: true })
      } catch {
        // already ended
      }
      return timeoutSettlement(state.messages.slice(msgCountBefore), state.externallyDisposed)
    }
  } else {
    await handle.agent.whenIdle()
  }

  const fresh = state.turnEnds.slice(turnEndCountBefore)
  const reason = fresh.length === 0 ? undefined : fresh[fresh.length - 1]
  return {
    ...(reason !== undefined ? { reason, kind: reason.kind } : {}),
    completed: reason?.kind === 'completed',
    texts: state.messages.slice(msgCountBefore),
    externallyDisposed: state.externallyDisposed,
  }
}

/** Machine-readable codes for resume failures (callers branch on code, not message text). */
export type ResumeFailure =
  | 'SESSION_LIVE'
  | 'SESSION_ALREADY_ACTIVE'
  | 'SESSION_LOG_MISSING'
  | 'SESSION_SETUP_REQUIRED'

/** Resume error. */
export class SessionResumeError extends Error {
  readonly code: ResumeFailure

  constructor(code: ResumeFailure, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'SessionResumeError'
    this.code = code
  }
}

/** Resume dispatch result. */
export interface ResumeTarget {
  resumed: boolean
  sessionId: SessionIdLike
  record?: SessionRecord
}

/** Get a human-readable sentence from any error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resume dispatch: the ledger is the only proof.
 * Ledger unavailable / no record / kind mismatch → **create a new one and ignore the passed id** (never overwrite someone else's record).
 */
export function resolveResumeTarget(
  store: { get(id: string): SessionRecord | null } | null,
  requestedId: string | undefined,
  mintPrefix: string,
  expectedKind?: 'ephemeral' | 'workspace',
  mintNew?: () => string,
): ResumeTarget {
  const mint = (): ResumeTarget => {
    const id = mintNew === undefined ? mintSessionId(mintPrefix) : mintNew()
    if (!SESSION_ID_SAFE.test(id)) {
      throw new Error(
        `${id} is not usable as a store file name (^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$)`,
      )
    }
    return { resumed: false, sessionId: asSessionId(id) }
  }
  if (store === null || requestedId === undefined || requestedId === '') return mint()
  const record = store.get(requestedId)
  if (record === null) return mint()
  if (expectedKind !== undefined && record.kind !== expectedKind) return mint()
  return { resumed: true, sessionId: asSessionId(requestedId), record }
}

/** Whether the session is still in the live layer (checked early for a readable error instead of letting callers guess from `already exists`). */
export function assertSessionNotLive(agents: DshAgentRegistryLike, sessionId: SessionIdLike): void {
  let live: DshAgentLike | undefined
  try {
    live = agents.get(sessionId)
  } catch {
    return
  }
  if (live !== undefined) {
    throw new SessionResumeError(
      'SESSION_LIVE',
      `session "${sessionId}" is still live; (use the handle that owns it, or dispose it before resuming)`,
    )
  }
}

/** Normalize raw errors thrown by resume into `SessionResumeError` (structured code first; regex only as fallback). */
export function toResumeError(error: unknown, sessionId: string): Error {
  if (error instanceof SessionResumeError) return error
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && code.startsWith('SESSION_')) {
    return new SessionResumeError('SESSION_LOG_MISSING', errorMessage(error), { cause: error })
  }
  const message = errorMessage(error)
  // Observed in production: when the same sessionId still has an active write handle, dsh rejects with this message
  if (/already owned by an active write handle|is still live/i.test(message)) {
    return new SessionResumeError(
      'SESSION_ALREADY_ACTIVE',
      `cannot resume "${sessionId}": ${message}（先 dispose 掉持有它的 handle 再续跑）`,
      { cause: error },
    )
  }
  if (/not found|SESSION_QUERY_SESSION_NOT_FOUND|no such session|ENOENT/i.test(message)) {
    return new SessionResumeError('SESSION_LOG_MISSING', `cannot resume "${sessionId}": ${message}`, {
      cause: error,
    })
  }
  return error instanceof Error ? error : new Error(message)
}

/** Agent scope composition result. */
export interface AgentScopeComposition {
  unsubscribe: () => void
  commit?: DshAgentSetupCommit
  presetId?: string
}

/** Compose the agent scope: **install listeners first → mount preset next → run caller setup last**. */
export async function composeAgentScope(options: {
  readonly ctx: unknown
  readonly agentCtx: unknown
  readonly sessionId: string
  readonly state: SessionRunState
  readonly hooks: ObserverHooks
  readonly presetId?: string | false | undefined
  readonly userSetup?: DshAgentSetup | undefined
}): Promise<AgentScopeComposition> {
  const unsubscribe = installObservers(options.agentCtx, options.sessionId, options.state, options.hooks)
  let mountedPresetId: string | undefined
  try {
    if (options.presetId !== false) {
      const presets = resolveAgentPresets(options.ctx)
      if (presets !== undefined) {
        const mounted = await presets.mount(options.agentCtx as DshContextLike, options.presetId)
        mountedPresetId = mounted.id === '' ? options.presetId : mounted.id
      } else if (typeof options.presetId === 'string') {
        mountedPresetId = options.presetId
      }
    }
    let commit: DshAgentSetupCommit | undefined
    if (options.userSetup !== undefined) {
      const result = await options.userSetup(options.agentCtx as DshContextLike)
      if (result !== undefined && result !== null) {
        if (typeof result.commit !== 'function') {
          throw new Error(
            'setup 的返回值必须是 `{ commit(): void }` 对象或 undefined；'
              + '返回裸函数会让 dsh 的 setupCommit?.commit() 抛 "is not a function"',
          )
        }
        commit = result
      }
    }
    return {
      unsubscribe,
      ...(commit !== undefined ? { commit } : {}),
      ...(mountedPresetId !== undefined ? { presetId: mountedPresetId } : {}),
    }
  } catch (error) {
    try {
      unsubscribe()
    } catch {
      // already rolled back
    }
    throw error
  }
}

/** Ledger write failure warning: logger → stderr → give up (three levels). */
export function warnLedgerWriteFailure(ctx: unknown, message: string): void {
  const logger = serviceOf<{ warn?: (m: string) => void }>(ctx, 'logger')
  if (typeof logger?.warn === 'function') {
    try {
      logger.warn(message)
      return
    } catch {
      // fall back to stderr
    }
  }
  try {
    process.stderr.write(`[dsh-magica-spellbook] ${message}\n`)
  } catch {
    // give up
  }
}

/** Agent options (re-exported to callers). */
export type { DshAgentOptions, DshAgentSetup, DshAgentSetupCommit, DshCancelCause, DshTurnEndReason }

/** Waterfall takeover constants (exported from one place so no call site hand-writes and drops an option). */
export const TAKEOVER_OPTIONS = WATERFALL_TAKEOVER
