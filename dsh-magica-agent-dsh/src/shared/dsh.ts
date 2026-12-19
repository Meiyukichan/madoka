/**
 * dsh type surface: **references dsh package types directly throughout**; no structural mirrors are hand-written here.
 *
 * Why we can have "zero runtime dependencies" and still reference types directly: `import type` is fully
 * erased at build time, so the output contains no `@deepseek-ai/*` (`scripts/verify.mjs` asserts this);
 * and because the types come from real packages, upgrading dsh makes `pnpm typecheck` fail immediately
 * instead of silently drifting.
 *
 * Dependency declarations are in package.json: these packages are listed in **both** `devDependencies`
 * (for `tsc` resolution) and `peerDependencies` (provided by the host at runtime, same as `dsh-magica-lattice`/`rune`).
 *
 * The only types "we produce" are the brand minters (`asSessionId` / `asMessageId` / `asReasoningEffortId` /
 * `asWorkspaceId`) and the producer declaration for {@link MessageSourceMap}:
 * dsh's brand functions are **values** (`SessionId()` etc.), and this package has zero dsh runtime imports,
 * so they can only be flattened in **one** place (brands are runtime no-ops, equivalent to dsh's own
 * minter functions); and `MessageSourceMap` is itself an extension point that dsh's official docs ask
 * producers to register via declaration merging.
 *
 * @module dsh-magica-agent-dsh/shared/dsh
 */

import type { Context, EventOptions, LoggerService } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentCancelCause,
  AgentHandle,
  AgentOptions,
  AgentRegistry,
  AgentSetup,
  AgentSetupCommit,
  CancelOptions,
  CreateAgentOptions,
  PreStepDecision,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import type { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { ContextSnapshotSection, MessageId } from '@deepseek-ai/dsh-llm'
import type { PermissionPresetService, PresetSpec } from '@deepseek-ai/dsh-permission-presets'
import type {
  Session,
  SessionEvent,
  SessionEventMap,
  SessionId,
  TurnEndReason,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import type { SessionTitleService } from '@deepseek-ai/dsh-session-title'
import type { Workspace, WorkspaceId, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
// The following are type-only empty imports **solely for declaration merging**:
// without them, `SessionEventMap` / cordis `Events` lacks the corresponding branches, and `tsc`
// errors directly on the `session/event` switch and on `ctx.on('sandbox/mode', ...)`.
import type {} from '@deepseek-ai/dsh-agent' // cordis Events：agent/created、agent/disposed …
import type {} from '@deepseek-ai/dsh-plan-mode' // SessionEventMap：plan/mode
import type {} from '@deepseek-ai/dsh-sandbox-policy' // SessionEventMap：sandbox/mode
import type {} from '@deepseek-ai/dsh-session' // cordis Events：session/event …
import type {} from '@deepseek-ai/dsh-user-approval' // cordis Events：approval/request；SessionEventMap：approval/*
import type {} from '@deepseek-ai/dsh-user-questions' // cordis Events：user-questions/request

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Plugin context injected by spellbook (`agent.inject()` / session context delivery).
     *
     * dsh's `MessageSourceMap` merges **by producer**, and our producer is "any named section":
     * the concrete `kind` is decided by the section name the caller gives (`spellbook-context` when unnamed).
     * V4 sources no longer carry the retired `plugin` field; `form` expresses the content shape:
     * - `snapshot`: current state, multi-part contributions go in `sections`;
     * - `instructions`: one-shot instructions, no sections;
     * - `notice`: a one-shot event, must carry a one-line `summary`.
     */
    'spellbook-context':
      | { kind: string; form?: 'snapshot'; sections: readonly ContextSnapshotSection[] }
      | { kind: string; form: 'instructions' }
      | { kind: string; form: 'notice'; summary: string }
  }
}

// ── Brand minters (runtime no-op, centralized here) ───────────────
//
// dsh brands are pure type markers, and the minter functions (`SessionId()` / `MessageId()`) are
// **value exports**; this package has zero `@deepseek-ai/*` runtime imports, so they are flattened at
// the single boundary of "JSON/caller string → dsh brand", equivalent to dsh's own minter implementation.

/**
 * Treat a plain string as dsh's `SessionId`.
 * @param id - The raw session id.
 * @returns The same string, with the brand.
 */
export function asSessionId(id: string): SessionId {
  return id as SessionId
}

/**
 * Treat a plain string as dsh's `MessageId`.
 * @param id - The raw message id.
 * @returns The same string, with the brand.
 */
export function asMessageId(id: string): MessageId {
  return id as MessageId
}

/** dsh's `ReasoningEffortId` (the brand on `AgentOptions`). */
export type DshReasoningEffortId = NonNullable<AgentOptions['reasoningEffort']>

/**
 * Treat a plain string as dsh's `ReasoningEffortId`.
 * @param effort - The string read from the route registration.
 * @returns The same string, with the brand.
 */
export function asReasoningEffortId(effort: string): DshReasoningEffortId {
  return effort as DshReasoningEffortId
}

/** dsh's `WorkspaceId`. */
export type DshWorkspaceId = WorkspaceId

/**
 * Treat a plain string as dsh's `WorkspaceId`.
 * @param id - Workspace id from the caller.
 * @returns The same string, with the brand.
 */
export function asWorkspaceId(id: string): DshWorkspaceId {
  return id as WorkspaceId
}

// ── Public type aliases (names preserved, shapes all come from dsh) ─

/** Session id (dsh's branded type). */
export type SessionIdLike = SessionId

/** Log service (cordis's `ctx.logger`, with leveled methods such as `warn`). */
export type DshLoggerLike = LoggerService

/** dsh session. */
export type DshSessionLike = Session

/** dsh agent instance. */
export type DshAgentLike = Agent

/** Handle returned by `agents.create()` / `resume()` (with disposer). */
export type DshAgentHandleLike = AgentHandle

/** Cancellation cause (`{ kind: 'user' } | { kind: 'parent' } | { kind: 'hook', reason } | { kind: 'disposed' }`). */
export type DshCancelCause = AgentCancelCause

/** The second argument of `cancel()`. */
export type DshCancelOptions = CancelOptions

/** Turn-end reason (the `reason` of `turn/end`, 7 kinds). */
export type DshTurnEndReason = TurnEndReason

/** Session event (dsh's mergeable discriminated union). */
export type DshSessionEvent = SessionEvent

/** Session event map (plugins can extend via merging). */
export type DshSessionEventMap = SessionEventMap

/** User message delivered to the agent. */
export type DshUserMessageLike = UserMessage

/** Return value of the `agent/pre-step` waterfall. */
export type DshPreStepDecision = PreStepDecision

/** Commit result of setup. */
export type DshAgentSetupCommit = AgentSetupCommit

/**
 * Setup callback used during creation.
 *
 * Same origin as dsh's {@link AgentSetup}, but this SDK forwards only `agentCtx` in `composeAgentScope()`
 * (`agent` is consumed by dsh's own creation transaction), so the second parameter is projected away—this is
 * not a new shape, just a narrowing of the real type to the surface we actually provide.
 */
export type DshAgentSetup = (agentCtx: Parameters<AgentSetup>[0]) => ReturnType<AgentSetup>

/** `agents.create()` input. */
export type DshCreateAgentOptions = CreateAgentOptions

/** `agents.resume()` input. */
export type DshResumeAgentOptions = ResumeAgentOptions

/** Per-agent options (model, etc.). */
export type DshAgentOptions = AgentOptions

/** Agent registry service (`ctx.agents`). */
export type DshAgentRegistryLike = AgentRegistry

/** Permission preset service (`ctx.permissionPresets`). */
export type DshPermissionPresetsLike = PermissionPresetService

/** Sandbox mode (dsh's `SandboxMode`, re-exported via `PresetSpec` to avoid an extra package import). */
export type DshSandboxMode = PresetSpec['sandbox']

/** Approval policy (dsh's `ApprovalPolicy`). */
export type DshApprovalPolicy = PresetSpec['approval']

/** Preset resolution service (`ctx.agentPresets`). */
export type DshAgentPresetsLike = AgentPresetRegistry

/** Title service (`ctx.sessionTitle`). */
export type DshSessionTitleLike = SessionTitleService

/** Workspace (the return value of `ctx.workspaceRegistry.get()`). */
export type DshWorkspaceLike = Workspace

/** Workspace registry (`ctx.workspaceRegistry`). */
export type DshWorkspaceRegistryLike = WorkspaceRegistry

/** Options for `ctx.on` (waterfall preemption uses `{ prepend: true, global: true }`). */
export type DshEventOptions = EventOptions

/** Host context (cordis). */
export type DshContextLike = Context

/** `$DSH_HOME` path resolution service (`dshHomePath` from `@deepseek-ai/dsh-home-paths`). */
export type DshHomePath = typeof dshHomePath

// ── Runtime helpers (these two are logic, not type mirrors) ────────

/**
 * Get a service: try `ctx.get(name)` first, then fall back to property access; both paths swallow exceptions.
 * @param ctx - cordis context (or its minimal structural surface).
 * @param name - Service name.
 * @returns The service or `undefined`.
 */
export function serviceOf<T>(ctx: unknown, name: string): T | undefined {
  const scope = ctx as { get?: (key: string) => unknown; [key: string]: unknown }
  if (typeof scope.get === 'function') {
    try {
      const value = scope.get(name)
      if (value !== undefined && value !== null) return value as T
    } catch {
      // Not registered: fall back to property access
    }
  }
  try {
    const value = scope[name]
    return value === undefined || value === null ? undefined : (value as T)
  } catch {
    return undefined
  }
}

/**
 * Register a side effect on the fiber (automatically reclaimed when the host unloads).
 * @param ctx - cordis context.
 * @param callback - Callback returning a disposer.
 * @param label - Diagnostic label.
 * @returns Manual unbind function.
 */
export function effectOf(ctx: unknown, callback: () => unknown, label: string): () => void {
  const scope = ctx as { effect?: (cb: () => unknown, label?: string) => unknown }
  if (typeof scope.effect !== 'function') return () => {}
  try {
    const dispose = scope.effect(callback, label)
    return typeof dispose === 'function' ? (dispose as () => void) : () => {}
  } catch {
    return () => {}
  }
}
