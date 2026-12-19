/**
 * The dsh type surface: **everything references types from the dsh packages directly**; no structural mirrors are
 * hand-written here.
 *
 * Why we can have "zero runtime dependencies" while still referencing types directly: `import type` is fully erased
 * at build time, so `@deepseek-ai/*` never appears in the output (`scripts/verify.mjs` asserts this); and the types
 * come from the real packages, so `pnpm typecheck` fails loudly when dsh is upgraded instead of drifting silently.
 *
 * For dependency declarations see package.json: these packages are listed **both** in `devDependencies` (for `tsc`
 * resolution) and `peerDependencies` (the host provides them at runtime, same semantics as `dsh-magica-lattice`/`rune`).
 *
 * The only types "we produce" are the brand casters (`asSessionId` / `asMessageId` / `asReasoningEffortId` /
 * `asWorkspaceId`) and the {@link MessageSourceMap} producer declaration:
 * dsh's brand functions are **values** (`SessionId()` etc.), while this package imports zero dsh at runtime, so they
 * can only be flattened in **one** place (brands are a runtime no-op, equivalent to dsh's own cast functions);
 * `MessageSourceMap` is, after all, an extension point dsh's own docs require producers to register via declaration merging.
 *
 * @module dsh-magica-spellbook/shared/dsh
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
// These are type-only empty imports **purely for declaration merging**:
// without them, `SessionEventMap` / cordis `Events` lack the corresponding branches, and `tsc` errors on
// the `session/event` switch and on `ctx.on('sandbox/mode', ...)`.
import type {} from '@deepseek-ai/dsh-agent' // cordis Events: agent/created, agent/disposed …
import type {} from '@deepseek-ai/dsh-plan-mode' // SessionEventMap: plan/mode
import type {} from '@deepseek-ai/dsh-sandbox-policy' // SessionEventMap: sandbox/mode
import type {} from '@deepseek-ai/dsh-session' // cordis Events: session/event …
import type {} from '@deepseek-ai/dsh-user-approval' // cordis Events: approval/request; SessionEventMap: approval/*
import type {} from '@deepseek-ai/dsh-user-questions' // cordis Events: user-questions/request

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Plugin context injected by spellbook (`agent.inject()` / session context delivery).
     *
     * dsh's `MessageSourceMap` merges **per producer**, and our producer is "any named section":
     * the concrete `kind` is the section name supplied by the caller (unnamed defaults to `spellbook-context`).
     * V4 source no longer carries the retired `plugin` field; `form` expresses the content shape:
     * - `snapshot`: current state, with multiple contributions in `sections`;
     * - `instructions`: one-shot instructions, no sections;
     * - `notice`: one-shot event, which must carry a single-line `summary`.
     */
    'spellbook-context':
      | { kind: string; form?: 'snapshot'; sections: readonly ContextSnapshotSection[] }
      | { kind: string; form: 'instructions' }
      | { kind: string; form: 'notice'; summary: string }
  }
}

// ── brand casters (runtime no-op, kept in one place) ────────────
//
// dsh's brands are pure type markers, while the cast functions (`SessionId()` / `MessageId()`) are **value exports**;
// this package imports zero `@deepseek-ai/*` at runtime, so we flatten them at the single boundary from
// "JSON/caller strings → dsh brand", equivalent to dsh's own cast implementation.

/**
 * Treat a plain string as a dsh `SessionId`.
 * @param id - Raw session id.
 * @returns The same string, with the brand.
 */
export function asSessionId(id: string): SessionId {
  return id as SessionId
}

/**
 * Treat a plain string as a dsh `MessageId`.
 * @param id - Raw message id.
 * @returns The same string, with the brand.
 */
export function asMessageId(id: string): MessageId {
  return id as MessageId
}

/** dsh's `ReasoningEffortId` (the brand on `AgentOptions`). */
export type DshReasoningEffortId = NonNullable<AgentOptions['reasoningEffort']>

/**
 * Treat a plain string as a dsh `ReasoningEffortId`.
 * @param effort - String read from a route registration.
 * @returns The same string, with the brand.
 */
export function asReasoningEffortId(effort: string): DshReasoningEffortId {
  return effort as DshReasoningEffortId
}

/** dsh's `WorkspaceId`. */
export type DshWorkspaceId = WorkspaceId

/**
 * Treat a plain string as a dsh `WorkspaceId`.
 * @param id - Workspace id supplied by the caller.
 * @returns The same string, with the brand.
 */
export function asWorkspaceId(id: string): DshWorkspaceId {
  return id as WorkspaceId
}

// ── Public type aliases (names kept, shapes all from dsh) ────────

/** Session id (dsh's branded type). */
export type SessionIdLike = SessionId

/** Log service (cordis `ctx.logger`, with level methods such as `warn`). */
export type DshLoggerLike = LoggerService

/** dsh session. */
export type DshSessionLike = Session

/** dsh agent instance. */
export type DshAgentLike = Agent

/** Handle returned by `agents.create()` / `resume()` (includes a disposer). */
export type DshAgentHandleLike = AgentHandle

/** Cancellation cause (`{ kind: 'user' } | { kind: 'parent' } | { kind: 'hook', reason } | { kind: 'disposed' }`). */
export type DshCancelCause = AgentCancelCause

/** Second argument of `cancel()`. */
export type DshCancelOptions = CancelOptions

/** Turn-end reason (`turn/end`'s `reason`, 7 `kind`s). */
export type DshTurnEndReason = TurnEndReason

/** Session event (dsh's mergeable discriminated union). */
export type DshSessionEvent = SessionEvent

/** Session event map (extensible via declaration merging). */
export type DshSessionEventMap = SessionEventMap

/** User message delivered to an agent. */
export type DshUserMessageLike = UserMessage

/** Return value of the `agent/pre-step` waterfall. */
export type DshPreStepDecision = PreStepDecision

/** Commit reply from setup. */
export type DshAgentSetupCommit = AgentSetupCommit

/**
 * Assembly callback at creation time.
 *
 * Same source as dsh's {@link AgentSetup}, but this SDK only forwards `agentCtx` in `composeAgentScope()`
 * (`agent` is consumed by dsh's own creation transaction), so the second parameter is projected away — this is
 * not a new shape, just the real type narrowed to the call surface we actually provide.
 */
export type DshAgentSetup = (agentCtx: Parameters<AgentSetup>[0]) => ReturnType<AgentSetup>

/** Input to `agents.create()`. */
export type DshCreateAgentOptions = CreateAgentOptions

/** Input to `agents.resume()`. */
export type DshResumeAgentOptions = ResumeAgentOptions

/** Per-agent options (model, etc.). */
export type DshAgentOptions = AgentOptions

/** Agent registry service (`ctx.agents`). */
export type DshAgentRegistryLike = AgentRegistry

/** Permission preset service (`ctx.permissionPresets`). */
export type DshPermissionPresetsLike = PermissionPresetService

/** Sandbox mode (dsh's `SandboxMode`, re-exported via `PresetSpec` to avoid one more package dependency). */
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

/** `ctx.on` options (waterfall takeover uses `{ prepend: true, global: true }`). */
export type DshEventOptions = EventOptions

/** Host context (cordis). */
export type DshContextLike = Context

/** `$DSH_HOME` path-resolution service (`dshHomePath` from `@deepseek-ai/dsh-home-paths`). */
export type DshHomePath = typeof dshHomePath

// ── Runtime helpers (these two are logic, not type mirrors) ──────

/**
 * Get a service: try `ctx.get(name)` first, then fall back to property access; both paths swallow errors.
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
 * Register a side effect on the fiber (automatically disposed when the host unloads).
 * @param ctx - cordis context.
 * @param callback - Callback returning a disposer.
 * @param label - Diagnostic label.
 * @returns A manual detach function.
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
