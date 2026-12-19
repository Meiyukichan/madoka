/**
 * dsh-magica-imp host entry: resolve config, prepare on-disk directories, assemble services.
 *
 * Host half only — the settings page lives in `src/client/imp`, and there is no HTTP
 * management surface (the IM adapter owns its own admin routes).
 * Only this file imports `@deepseek-ai/dsh-tools`: the assembly layer produces pure specs.
 *
 * @module dsh-magica-castboard/host/imp
 */
import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'
import { IMP_SDK_VERSION, type ImpService as ImpServiceContract } from '@meiyukichan/dsh-magica-imp'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { DefineToolOptions, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { assemble } from './assembly.ts'
import { ContextReinjector, type AgentScope } from './context/reinject.ts'

/** Narrow face of the host agents service: only need to get an agent by session. */
interface AgentsFace {
  get(sessionId: string): AgentScope | undefined
}
import { createTeamworkGateway } from './gateway/teamwork.ts'
import type { ImpConfig } from './config.ts'
import type { InteractionClient } from './interactions/bridge.ts'
import { resolveConfig } from './config.ts'
import { syncScaffold } from './scaffold.ts'
import { ensureDir } from './storage/atomic.ts'
import { cleanStaleLocks } from './storage/lock.ts'
import { partnerRoot, scaffoldDir, templatesDir } from './storage/paths.ts'
import { createExternalInteractionSource } from './interactions/external-source.ts'
import { CASTBOARD_SERVICE } from '../exec/interaction-face.ts'
import type { ExternalInteractionSource } from '../exec/interactions.ts'

export type { ImpConfig }

/** Dependencies castboard provides to the assistant host (taken directly within the package, not via service discovery). */
export interface AssistantDeps {
  /** Interaction source: lazily evaluated, available only after runtime is built. */
  readonly castboardInteractions?: () => InteractionClient | undefined
  /**
   * Hand "pending items claimed by the assistant" to castboard and merge them into its `InteractionService.cache`.
   *
   * That way questions are visible and answerable on the DSH side (session cards / interaction
   * overview / sidebar badge) and on the IM side alike, and the first answer wins.
   */
  readonly publishInteractions?: (source: ExternalInteractionSource) => void
  /**
   * Main SDK client (lazily obtained).
   *
   * It must be reused because a gateway-created client has no auth, so `client.accountId` is
   * empty and issue creation fails with `owner-account-missing`. The host has it only after
   * `ready()`, hence a function.
   */
  readonly teamworkClient?: () => unknown
  /** Local instance identifier (identity file takes priority; see `resolveSelfDevice`). */
  readonly instance?: () => string | undefined
}

/**
 * Assembly entry of the assistant host: called by castboard's `apply`.
 *
 * Before the merge it was a standalone plugin (`export const name` / `inject` / `apply`); now
 * castboard is the host, the service name is still `'imp'` (IM integration plugins get it via
 * `ctx.get('imp')`), and its lifecycle follows castboard.
 *
 * @param ctx - Host ctx (the same one as castboard).
 * @param config - Assistant config (from `config.imp`).
 */
export function applyAssistant(ctx: unknown, config: ImpConfig = {}, deps: AssistantDeps = {}): void {
  const resolved = resolveConfig(config)
  const log = createEventLogger('dsh-magica-imp')

  for (const dir of [resolved.root, partnerRoot(resolved.root), templatesDir(resolved.root), scaffoldDir(resolved.root)]) {
    ensureDir(dir)
  }

  // Document templates: shipped with the package, materialized once at startup (skipped when content matches)
  try {
    // Resources ship with the package: `files` in `package.json` includes `resources`, and build
    // output is in `<pkg>/lib/`, so go up one level from `lib/` to the package root (one level
    // more lands outside the package, where the directory does not exist).
    const packageScaffold = join(import.meta.dirname, '..', 'resources', 'assistant-scaffold')
    if (!existsSync(packageScaffold)) {
      // Skipping silently would leave assistants on a fresh environment without templates, with only an info log.
      log.logEvent('warn', 'scaffold-missing', packageScaffold)
    }
    const synced = syncScaffold(packageScaffold, resolved.root, scaffoldDir(resolved.root))
    log.logEvent('info',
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
    ...(deps.castboardInteractions === undefined ? {} : { castboardInteractions: deps.castboardInteractions }),
  })

  const face = ctx as {
    provide?: (name: string, impl: unknown) => void
    effect?: (callback: () => unknown, label?: string) => unknown
    get?: (name: string) => unknown
  }
  // This process already has an imp service: the plugin was loaded twice (for example an imp row
  // in the profile plus another via castboard's patch). Two instances keep separate pending-
  // interaction tables and cannot see each other's questions — no error, just "cards sometimes
  // do not arrive", so it must be recorded.
  const existing = ((): unknown => {
    try {
      return face.get?.('imp')
    } catch {
      return undefined
    }
  })()
  if (existing !== undefined && existing !== null) {
    log.logEvent('warn', 'imp-duplicate-instance',
      '本进程已存在 imp 服务：插件被加载了两次，交互待决表会分裂（检查 profile 的行清单）')
  }
  // The implementation must satisfy the SDK contract: a signature drift fails to compile here rather than at an integrator's runtime.
  const service: ImpServiceContract = handle.service
  face.provide?.('imp', Object.assign(service, { sdkVersion: IMP_SDK_VERSION }))

  // Default shared-library gateway: imp brings its own teamwork implementation, so integration plugins need not know the shared library.
  try {
    handle.service.useGateway(createTeamworkGateway({
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    ...(deps.teamworkClient === undefined
      ? {}
      : { clientOf: () => deps.teamworkClient?.() as never }),
    ...(deps.instance === undefined ? {} : { instanceOf: () => deps.instance?.() }),
  }))
    log.logEvent('info', 'gateway-installed', 'teamwork')
  } catch (error) {
    log.logEvent('warn', 'gateway-install-failed', error instanceof Error ? error.message : String(error))
  }
  face.effect?.(() => () => {
    handle.dispose()
    log.logEvent('info', 'imp-stopped', '插件卸载')
    log.dispose()
  }, 'dsh-magica-imp: service')

  /**
   * §6.5 named context re-injection: context is history messages, which compaction summarizes
   * away and which also fall out of sync with sections after a system prompt rebuild, so imp
   * watches its own sessions and injects once more. Delivery uses the host's `injectContext`
   * (plugin context messages) and only appends to the next step of the current turn without
   * starting a new turn.
   */
  const GLOBAL_LISTENER = { global: true } as const
  const runtime = ctx as unknown as {
    /**
     * Event listener. **Must pass `global: true`**: `session/event` is emitted from the session's
     * agent scope, and without global it is filtered out by context, so only a few sessions
     * receive it (observed as some assistant sessions missing the hook).
     */
    on?: (
      name: string,
      listener: (...args: never[]) => void,
      options?: { prepend?: boolean; global?: boolean },
    ) => (() => void) | undefined
    get?: (name: string) => unknown
  }
  const reinjector = new ContextReinjector({
    routeOf: sessionId => handle.routeOfSession(sessionId),
    render: (sessionId, options) => handle.contextsOfSession(sessionId, options),
    agentOf: sessionId => (runtime.get?.('agents') as AgentsFace | undefined)?.get(sessionId),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  face.effect?.(() => {
    // When an assistant session first appears: inject context once (tier ③, shown in the UI as
    // "context injection · <name>") and attach the session's question/approval claim. Re-injection
    // after compaction is watched by the reinjector on this session's own scope.
    const offEvent = runtime.on?.('session/event', (session: { id?: string }) => {
      if (session.id === undefined) return
      // Both filter internally by routeOf / track, so ordinary task sessions are never touched.
      reinjector.attach(session.id)
      handle.attachInteractionBridges(session.id)
    }, GLOBAL_LISTENER)
    /**
     * Session restore (`agent/created`, with `source` as `resume` / `startup`) makes the host
     * rebuild the system prompt, which is the exact moment to "check once more": fill it in if
     * history lacks it, leave it alone if not.
     *
     * There is no "system prompt injection completed" event — `system-prompt/change` fires when a
     * section is registered/unregistered, and `system-prompt/assemble` runs on every step;
     * binding them would re-inject on every step.
     */
    const offCreated = runtime.on?.('agent/created', (payload: {
      agent?: { session?: { id?: string } }
      source?: string
    }) => {
      // `agent/created` is serial: a throwing listener fails the session creation itself.
      // Context rendering walks every registered node, so one plugin with an invalid tag
      // would otherwise stop the assistant from starting at all.
      try {
        const sessionId = payload?.agent?.session?.id
        if (sessionId === undefined) return
        // Log trigger frequency and source: this log directly answers "will it inject every turn".
        log.logEvent('info', 'imp-context-recheck', `${sessionId}: ${payload.source ?? 'unknown'}`)
        reinjector.recheck(sessionId, payload.source)
        // When the group name changes the session is often not started yet (the title can only be recorded on the issue side first); patch the session title once here.
        handle.syncSessionTitle(sessionId)
      } catch (error) {
        log.logEvent('warn', 'imp-context-recheck-failed',
          error instanceof Error ? error.message : String(error))
      }
    }, GLOBAL_LISTENER)
    return () => {
      offEvent?.()
      offCreated?.()
      reinjector.dispose()
    }
  }, 'dsh-magica-imp: context-reinject')

  handle.service.markReady()
  handle.start()

  // Hand pending items claimed by the assistant to castboard: one dataset shared by the DSH side and the IM side (first answer wins).
  deps.publishInteractions?.(createExternalInteractionSource(handle.nativeInteractions))

  // §4.8: workspaceRegistry may become ready after imp (castboard also waits with ctx.inject);
  // reconcile workspace titles to assistant names as soon as the service appears; later
  // assistant-table changes are covered by assembly's onChange.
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

  // Context has **two legs**; missing one always leaves a gap:
  //
  // ① Creation leg (here): register a provider with castboard, which synchronously takes context
  //    once when creating the session. It goes by `issueId` and does not rely on
  //    `assigneeSessionId` already being in the relation table — and the engine order is exactly
  //    "start the session → then write the relation table" — so with only the runtime leg a new
  //    session's first turn has no context at all.
  // ② Runtime leg (the reinjector above): handles re-injection after restore / compaction.
  //
  // Duplicates are handled by `deliveredKinds`: a `source.kind` already in history is not injected again.
  //
  // **Mind the ordering**: the `castboard` service is provided in `createRuntime()`, while this
  // function runs before it, so a single `ctx.get` is not enough — it must use
  // `ctx.inject([CASTBOARD_SERVICE], …)` to wait for it.
  const providerOffs: Array<() => void> = []
  const registerProviders = (): boolean => {
    const castboard = (ctx as { get?: (key: string) => unknown }).get?.(CASTBOARD_SERVICE) as
      | {
          contexts?: { register: (provider: (input: { issueId?: string }) => readonly unknown[]) => () => void }
          sections?: { register: (provider: (input: { issueId?: string }) => readonly unknown[]) => () => void }
          comments?: {
            annotate: (commentId: string, annotation: { readonly tag: string; readonly text: string }) => () => void
          }
        }
      | undefined
    if (castboard?.contexts === undefined && castboard?.sections === undefined) return false
    if (castboard.contexts !== undefined) {
      providerOffs.push(castboard.contexts.register(input => {
        if (input?.issueId === undefined) return []
        return handle.taskContextsOf(input.issueId)
      }))
    }
    if (castboard.sections !== undefined) {
      providerOffs.push(castboard.sections.register(input => {
        if (input?.issueId === undefined) return []
        return handle.taskContextsOf(input.issueId).map(item => ({
          name: item.name,
          text: item.text,
          ...(item.order === undefined ? {} : { order: item.order }),
        }))
      }))
    }
    log.logEvent('info', 'imp-context-providers-registered',
      `contexts=${String(castboard.contexts !== undefined)} sections=${String(castboard.sections !== undefined)}`)
    return true
  }
  // Attach structured annotations such as reminders to comments; castboard does not know imp and only exposes the generic comments.annotate.
  const registerCommentAnnotator = (): boolean => {
    const castboard = (ctx as { get?: (key: string) => unknown }).get?.(CASTBOARD_SERVICE) as
      | {
          comments?: {
            annotate: (commentId: string, annotation: { readonly tag: string; readonly text: string }) => () => void
          }
        }
      | undefined
    if (castboard?.comments?.annotate === undefined) return false
    const comments = castboard.comments
    handle.service.messages.setCommentAnnotator((commentId, annotation) => comments.annotate(commentId, annotation))
    log.logEvent('info', 'imp-comment-annotator-registered', 'comments')
    return true
  }
  // Unregister on dispose (`face.effect` can be created during apply; no need to wait for the service).
  face.effect?.(() => () => {
    handle.service.messages.setCommentAnnotator(undefined)
    for (const off of providerOffs.splice(0)) {
      try {
        off()
      } catch {
        // The service may have been torn down with the plugin
      }
    }
  }, 'dsh-magica-imp: context-provider-disposers')

  if (!registerCommentAnnotator()) {
    if (typeof inject === 'function') {
      inject.call(ctx, [CASTBOARD_SERVICE], () => {
        if (!registerCommentAnnotator()) {
          log.logEvent('info', 'imp-comment-annotator-missing', 'castboard 服务没有 comments 面，提醒附注将跳过')
        }
      })
    } else {
      log.logEvent('info', 'imp-comment-annotator-missing', '宿主不支持 ctx.inject，提醒附注将跳过')
    }
  }

  if (!registerProviders()) {
    if (typeof inject === 'function') {
      // The service is not provided yet: wait for it before registering (the only correct moment).
      inject.call(ctx, [CASTBOARD_SERVICE], () => {
        if (!registerProviders()) {
          log.logEvent('info', 'imp-context-providers-missing', 'castboard 服务没有 contexts/sections 面，只走运行时投递')
        }
      })
    } else {
      log.logEvent('info', 'imp-context-providers-missing', '宿主不支持 ctx.inject，只走运行时投递')
    }
  }

  // Degrade when optional services are absent (does not block startup): agents is used for context
  // injection, and without it only manual deliver works. workspace is not registered yet during
  // apply and imp does not depend on it, so it is not part of the check.
  const missing = (() => {
    try {
      return (ctx as { get?: (key: string) => unknown }).get?.('agents') === undefined ? ['agents'] : []
    } catch {
      return ['agents']
    }
  })()
  handle.service.reportDegraded(missing)
}
