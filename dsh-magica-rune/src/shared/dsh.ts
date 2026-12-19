/**
 * **Structural declarations** of the dsh runtime surface used by this package.
 *
 * Why not thread `Context` through every function: this package only needs a subset of the
 * Cordis Context. Narrowing it to a structural interface lets tests build minimal fake contexts
 * and keeps cordis generics/service augmentations from leaking into the plugin's internal API.
 *
 * But structures cannot be hand-written from thin air: `_DshContextMatchesRuntime` below requires
 * the real `Context` to satisfy `DshContext` at compile time. When the dsh 0.2.1-rc.5 API
 * changes, this turns red.
 * @module dsh-magica-rune/shared/dsh
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'

/** `@deepseek-ai/cosmokit`'s `Volatile<T>`: a read-only reference whose value the loader updates in place. */
export interface VolatileRef<T> {
  get(): T
}

/** Cordis logger (`ctx.logger`). */
export interface DshLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
}

/**
 * Subset of Cordis `Context`.
 * The callback of `effect(cb, label)` returns a disposer; `on` returns a disposer;
 * `get(name)` reads an optional service and may return undefined (AGENTS §2.4).
 */
export interface DshContext {
  get<T = unknown>(name: string): T | undefined
  /**
   * Event subscription. Payloads differ by event name and are not modeled individually here:
   * listener parameters are `unknown[]`, narrowed by the caller according to the event contract
   * (`args[0] as XxxPayload`).
   *
   * Note: **do not** use `never[]`: with `noUncheckedIndexedAccess`, `args[0]` would become
   * `never | undefined`, and TS rejects `as XxxPayload` as "types have no overlap" (TS2352).
   */
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  effect(callback: () => (() => unknown) | Iterable<() => unknown>, label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: DshContext) => void): void
  readonly logger: DshLogger
  readonly fiber: unknown
  readonly tools: DshTools
  readonly webServer: DshWebServer
  readonly systemPrompt: DshSystemPrompt
}

/** Element of `tools.schemas()` (`packages/core/tools/src/index.ts:1282-1294`). */
export interface ToolSchema {
  readonly name: string
  readonly description?: string
}

/** Execution object seen by guard (`packages/core/tools/src/index.ts:326-352, 393-398`). */
export interface ToolExecution {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: DshAgent
}

/** Monotonic rejection: returning a reason rejects (`:723-731`). */
export type ToolGuard = (exec: ToolExecution) => string | undefined

/** View filtering (`:696-705`). */
export interface ToolRestriction {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

/** `ctx.tools`（`:1097-1262`）。 */
export interface DshTools {
  guard(guard: ToolGuard): () => void
  restrict(filter: ToolRestriction): () => void
  schemas(scope?: object): ToolSchema[]
  get(name: string, scope?: object): unknown
}

/** `SkillInvocationPolicy`（`packages/skill/skill/src/index.ts:48-54`）。 */
export interface SkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

/** `SkillRegistration` (`:94-100`): source is required, description must be non-empty. */
export interface SkillRegistration {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly source: string
  readonly invocation?: SkillInvocationPolicy
  readonly provider?: string
}

/** Minimal subset of `SkillSummary`. */
export interface SkillSummary {
  readonly name: string
  readonly description?: string
  readonly source?: string
  readonly invocation?: SkillInvocationPolicy
}

/** `SkillCatalogSnapshot` (`:231-236`): note the field is `complete`, not `incomplete`. */
export interface SkillCatalogSnapshot {
  readonly skills: SkillSummary[]
  readonly complete: boolean
}

/** `ctx.skills`（`:439-500`）。 */
export interface DshSkills {
  register(skill: SkillRegistration): () => void
  list(options?: SkillViewOptions): Promise<SkillSummary[]>
  snapshot(options?: SkillViewOptions): Promise<SkillCatalogSnapshot>
  get(name: string, options?: SkillViewOptions): Promise<unknown>
}

/** `SkillViewOptions` (`:116-119`): `scope` is a ScopeKey, and the agent instance is its value. */
export interface SkillViewOptions {
  readonly cwd?: string
  readonly signal?: AbortSignal
  readonly scope?: object
}

/** `SessionHeader`（`packages/core/session/src/types.ts:91-105`）。 */
export interface SessionHeader {
  readonly id: string
  readonly cwd?: string
}

/** Minimal subset of `Agent` (`packages/core/agent/src/runtime-types.ts:163-242`). */
export interface DshAgent {
  readonly id: string
  readonly ctx: DshContext
  readonly session: { readonly header: SessionHeader }
}

/** `PromptSection` (`packages/core/system-prompt/src/index.ts:52-76`): has no `title`. */
export interface PromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: unknown) => string)
  readonly interpolate?: boolean
  readonly complete?: boolean
}

/** Section within the assemble waterfall. */
export interface AssembledSection {
  readonly name: string
  text: string
  readonly interpolate?: boolean
}

/** Minimal subset of `PromptAssembly`: `sections` is mutable (it is a mutable array in the source). */
export interface PromptAssembly {
  sections: AssembledSection[]
  readonly [key: string]: unknown
}

/** `ctx.systemPrompt`（`:454-472`）。 */
export interface DshSystemPrompt {
  section(section: PromptSection): () => void
  getSectionOrder(name: string): number
}

/** `WebRoute`（`packages/host/webserver/src/index.ts:38-58`）。 */
export interface WebRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => void | Promise<void>
}

/** `ctx.webServer`（`:160-173`）。 */
export interface DshWebServer {
  register(route: WebRoute): () => void
}

/** `Workspace` (`packages/workspace/workspace/src/types.ts:63-91`): has no `name`. */
export interface DshWorkspace {
  readonly id: string
  readonly path: string
  readonly title?: string
}

/** `ctx.workspaceRegistry`（`packages/workspace/workspace/src/index.ts:284-298, 493-506`）。 */
export interface DshWorkspaceRegistry {
  list(): DshWorkspace[]
  /** **Rejects** if the path does not exist; returns undefined if it exists but is unregistered. */
  resolveByPath(path: string): Promise<DshWorkspace | undefined>
}

/** `Scope`（`packages/core/scope/src/index.ts:104-147`）。 */
export interface DshScope {
  readonly ctx: DshContext
  dispose(): Promise<void>
}

/** Payload of `agent/created` (`packages/core/agent/src/runtime-types.ts:248-261`). */
export interface AgentCreatedPayload {
  readonly agent: DshAgent
  readonly source?: string
  readonly signal?: AbortSignal
}

/** Payload of `agent/disposed` (`:270`). */
export interface AgentDisposedPayload {
  readonly agent: DshAgent
}

/** Compile-time guard: the real `Context` must cover the structural subset this package uses (not vice versa). */
type AssertAssignable<From extends To, To> = From
type _DshContextMatchesRuntime = AssertAssignable<Context, DshContext>
