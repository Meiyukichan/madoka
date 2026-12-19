/**
 * Assembly: wire up registries, context delivery, tools, session discovery, and the curator.
 *
 * All side effects are collected in the returned handle's `dispose()` (`ctx.effect` wraps once at
 * the entry). `wrapTool` is injected by the entry — only the entry imports
 * `@deepseek-ai/dsh-tools`, so assembly and unit tests do not drag in 10 baseline peers.
 *
 * @module dsh-magica-castboard/host/imp/assembly
 */
import { join } from 'node:path'

import type { EventLogger } from '@meiyukichan/dsh-magica-spellbook'

import type { ResolvedConfig } from './config.ts'
import {
  RememberedStore,
  insertAfterProtocol,
  rememberedContextEntry,
} from './context/assistant-memory.ts'
import { buildPersonaXml } from './context/persona-context.ts'
import { loadPersonaContext, readDisciplineRules } from './context/persona-source.ts'
import { buildProtocolXml } from './context/protocol-context.ts'
import { SECTION_ORDER, personaSectionOf, protocolSectionOf } from './context/sections.ts'
import { Curator, type TickSummary } from './curator/service.ts'
import { CuratorSessionRunner } from './curator/session-runner.ts'
import { defaultChannels, type CuratorChannel } from './curator/schema.ts'
import { InteractionBridge, type InteractionClient } from './interactions/bridge.ts'
import { createHttpInteractionClient } from './interactions/client.ts'
import { composeInteractionClients } from './interactions/compose.ts'
import { deferredInteractionClient } from './interactions/deferred.ts'
import { createApprovalDenier } from './interactions/approval-source.ts'
import { createNativeQuestionSource } from './interactions/native-source.ts'
import {
  createPreferringInteractionClient,
  createServiceInteractionClient,
  type CastboardInteractionsFace,
  type InteractionSource,
} from './interactions/service-client.ts'
import { appendNote } from './notes/queue.ts'
import { readLinkTable } from './sessions/link.ts'
import { LinkWatcher } from './sessions/watcher.ts'
import { SessionRegistry } from './sessions/registry.ts'
import { castboardLinkFile, partnerRoot, rememberTrackRelative } from './storage/paths.ts'
import { ImpService } from './service.ts'
import { isStaleIssue } from './tracks/schema.ts'
import { buildImpNoteSpec, type ImpNoteSpec } from './tools/imp-note.ts'
import { buildImpResponseSpec, type ImpResponseSpec } from './tools/imp-response.ts'

export type ToolSpec = ImpResponseSpec | ImpNoteSpec

/** castboard's mount prefix on this process's web service (hard-coded constant in `dsh-magica-castboard`). */
export const CASTBOARD_BASE_PATH = '/api/castboard'

/** Workspace title retries: count and interval (DSH workspaces register later than the assistant table, so the startup tick always misses). */
export const TITLE_RETRY_MS = 15_000
export const MAX_TITLE_RETRIES = 4

/**
 * Workspace title reconciliation (§4.8): DSH registers workspaces by cwd, with the directory name
 * (appId) as the default title; one assistant per library directory, so the title should be the
 * assistant name. Only logs info when the workspace service is missing.
 */
export async function syncWorkspaceTitles(ctx: unknown, service: ImpService, log: EventLogger): Promise<number> {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  let workspaces: readonly { path?: unknown; title?: unknown; setTitle?: (title: string) => Promise<void> }[] = []
  try {
    // DSH's service name is `workspaceRegistry` (`ctx.workspaceRegistry`); `workspace` is only a legacy fallback.
    const workspace = (face?.get?.('workspaceRegistry') ?? face?.get?.('workspace')) as
      | { list?: () => readonly never[] }
      | undefined
    if (typeof workspace?.list !== 'function') {
      log.logEvent('info', 'workspace-title-skipped', '缺少可选服务: workspaceRegistry')
      return 0
    }
    workspaces = workspace.list()
  } catch (error) {
    log.logEvent('warn', 'workspace-title-skipped', error instanceof Error ? error.message : String(error))
    return 0
  }

  let retitled = 0
  for (const app of service.apps.list()) {
    const target = normalizePath(app.libraryDir)
    const hit = workspaces.find(item =>
      typeof item.path === 'string' && normalizePath(item.path) === target && typeof item.setTitle === 'function')
    if (hit === undefined || hit.title === app.name) continue
    try {
      await hit.setTitle?.(app.name)
      retitled += 1
      log.logEvent('info', 'workspace-retitled', `${String(hit.path)} → ${app.name}`)
    } catch (error) {
      log.logEvent('warn', 'workspace-retitle-failed', `${String(hit.path)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return retitled
}

/**
 * DSH's "archived sessions" set (workspaceRegistry.archivedSessionIds).
 * Archived means the session is closed and castboard cannot restore it, so the caller replaces the
 * issue accordingly; treated as an empty set when the service is not ready.
 */
function archivedSessionIdsOf(ctx: unknown): ReadonlySet<string> {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  const registry = (face?.get?.('workspaceRegistry') ?? face?.get?.('workspace')) as
    | { archivedSessionIds?: readonly unknown[] }
    | undefined
  const ids = registry?.archivedSessionIds
  return new Set(Array.isArray(ids) ? ids.map(String) : [])
}

/** Path comparison: case-insensitive on Windows, with separators normalized. */
function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Sync the new title to DSH's session title (the sidebar row).
 *
 * `retitle` changes the shared-library issue title; the session title is pinned at session creation
 * and never follows, so a renamed group must be patched here. Silently skip when the session/service
 * is unavailable — the title is cosmetic and must not affect the main path.
 *
 * @param ctx - Plugin ctx.
 * @param sessionId - Session id.
 * @param title - New title.
 * @param log - Log sink.
 */
function renameSessionTitle(
  ctx: unknown,
  sessionId: string,
  title: string,
  log: { logEvent: (level: 'info' | 'warn', event: string, detail: string) => void },
): void {
  try {
    const face = ctx as { get?: (name: string) => unknown }
    const agents = face.get?.('agents') as
      | { get?: (id: string) => { session?: unknown } | undefined }
      | undefined
    const agent = agents?.get?.(sessionId)
    if (agent?.session === undefined) {
      // The session is not running (process just started, not restored yet): record it and retry via the restore flow after restart.
      log.logEvent('warn', 'session-retitle-skipped', `${sessionId}: agent or session is not live`)
      return
    }
    const titles = face.get?.('sessionTitle') as
      | { rename?: (session: unknown, title: string) => unknown }
      | undefined
    if (titles?.rename === undefined) {
      log.logEvent('warn', 'session-retitle-skipped', `${sessionId}: sessionTitle service is unavailable`)
      return
    }
    titles.rename(agent.session, title)
    log.logEvent('info', 'session-retitled', `${sessionId}: ${title}`)
  } catch (error) {
    log.logEvent('warn', 'session-retitle-failed', `${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Get a session's agent-scoped ctx (needed for question takeover and section patching).
 *
 * @param ctx - Plugin ctx.
 * @param sessionId - Session id.
 * @returns Agent-scoped ctx; undefined when the session is not active.
 */
function agentCtxOf(ctx: unknown, sessionId: string): unknown {
  try {
    const agents = (ctx as { get?: (name: string) => unknown }).get?.('agents') as
      | { get?: (id: string) => { ctx?: unknown } | undefined }
      | undefined
    return agents?.get?.(sessionId)?.ctx
  } catch {
    return undefined
  }
}

/**
 * Get the in-process interaction face provided by castboard; undefined when absent (or not ready), so the caller falls back to HTTP.
 */export function castboardClientOf(ctx: unknown): InteractionClient | undefined {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  try {
    const service = face?.get?.('castboard') as CastboardInteractionsFace | undefined
    const interactions = service?.interactions
    if (interactions === undefined || typeof interactions.list !== 'function') return undefined
    return createServiceInteractionClient(interactions)
  } catch {
    return undefined
  }
}

/**
 * Base URL for the HTTP fallback: fixed path + this machine's web service origin.
 * `getOrigin()` is the port the user actually visits, so changing ports needs no config change;
 * falls back to `DSH_WEB_URL` when the service is not listening yet.
 */
export function defaultInteractionBase(ctx: unknown): string | undefined {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  try {
    const server = face?.get?.('webServer') as { getOrigin?: () => string } | undefined
    const origin = server?.getOrigin?.()
    if (typeof origin === 'string' && origin !== '') return `${origin.replace(/\/+$/, '')}${CASTBOARD_BASE_PATH}`
  } catch {
    // Not listening yet: fall back to the environment variable
  }
  const fromEnv = process.env['DSH_WEB_URL']
  return fromEnv === undefined || fromEnv === '' ? undefined : `${fromEnv.replace(/\/+$/, '')}${CASTBOARD_BASE_PATH}`
}

export interface AssemblyOptions {
  readonly ctx: unknown
  readonly config: ResolvedConfig
  readonly log: EventLogger
  /** Wrap a pure spec into a DSH tool; injected by the entry, tests may use the identity function. */
  readonly wrapTool?: (spec: ToolSpec) => unknown
  /** Register tools; defaults to `ctx.tools.register`. */
  readonly registerTool?: (tool: unknown) => void
  readonly setTimer?: (run: () => void | Promise<void>, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly channels?: readonly CuratorChannel[]
  /** Disable the curator (for tests or read-only assembly). */
  readonly curator?: boolean
  /** Interaction polling client; no polling when omitted (tests or interactions disabled). */
  readonly interactionClient?: InteractionClient
  /**
   * Get castboard's interaction source within the package (lazily evaluated: only after runtime is built).
   *
   * After the merge this is the only source — no `ctx.get('castboard')` and no HTTP needed.
   */
  readonly castboardInteractions?: () => InteractionClient | undefined
}

export interface AssemblyHandle {
  readonly service: ImpService
  readonly sessions: SessionRegistry
  /** Interaction bridge; undefined when no client was passed. */
  readonly interactions?: InteractionBridge
  /** The interaction leg the assistant claims itself (injected into castboard's pending table so the DSH side sees it too). */
  readonly nativeInteractions: InteractionClient
  /** Triggers: relation-table polling + curator timer + interaction polling. */
  start(): void
  /** One session-discovery pass (called directly by tests). */
  pollSessions(): ReturnType<LinkWatcher['poll']>
  /** Patch the title once the session runs (when the group name changes the session is often not started yet). */
  syncSessionTitle(sessionId: string): boolean
  /**
  /**
   * Named context prepared for castboard's **formal sessions** (resolve assistant/channel by issue).
   * castboard merges them into StartSessionOptions.context → present from the first turn (same path as task-protocol).
   */
  taskContextsOf(issueId: string | undefined): readonly {
    name: string
    text: string
    form?: 'instructions'
    /** Ordering when used as a system prompt section (sections require a number). */
    order?: number
  }[]

  /**
   * Workspace title reconciliation (§4.8): DSH workspaces are created by cwd with the directory
   * name (appId) as the default title; imp changes it to the assistant name. Only logs info when
   * the workspace service is missing.
   */
  syncWorkspaceTitles(): Promise<number>

  /** Session → our route (assistant + channel); undefined for sessions that are not ours. */
  routeOfSession(sessionId: string): { readonly appId: string; readonly trackId: string } | undefined
  /**
   * The session's current named context (computed each time, for re-injection, §6.5).
   * With `afterCompaction: true`, also includes replies the assistant kept with `imp_response
   * remember:true`, and consumes/archives the current remember window while rendering.
   */
  contextsOfSession(sessionId: string, options?: { readonly afterCompaction?: boolean }): readonly {
    name: string
    text: string
    form?: 'instructions'
    order?: number
  }[]
  /** All session ids known to imp (sections are re-mounted one by one when the system prompt is rebuilt). */
  sessionIds(): readonly string[]
  /**
   * Mount interaction claims (questions + approvals) on this assistant session's agent scope.
   *
   * Events are scope-filtered, so only listeners within scope reliably receive them; call once
   * when the session appears — it is idempotent.
   *
   * @returns Whether this call newly mounted at least one.
   */
  attachInteractionBridges(sessionId: string): boolean

  /** One curator tick (called directly by tests). */
  tickCurator(): Promise<TickSummary>
  dispose(): void
}

export function assemble(options: AssemblyOptions): AssemblyHandle {
  const { config, log } = options
  const service = new ImpService(config, log)
  const remembered = new RememberedStore({
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  service.apps.ready()
  service.tracks.ready()

  const sessions = new SessionRegistry({
    apps: service.apps,
    templates: service.templates,
    tracks: service.tracks,
    // Ownership computed live: our issueIds (imp-tracks) × castboard relation table's assigneeSessionId.
    issueIdsOf: () => service.tracks.allIssueIds(),
    linkTableOf: () => readLinkTable(castboardLinkFile(config.root)),
  })
  // §4.4 condition 3: replace the issue when its session is gone.
  // Replacing must distinguish "the relation table lacks this issue" from "the session has not
  // started": the latter is always reused (doc 5.2).
  service.tracks.setHasLink(issueId => sessions.hasLink(issueId))
  service.tracks.setSessionOf(issueId => sessions.sessionOf(issueId))
  // An archived session is closed: DSH's workspaceRegistry.archivedSessionIds is the sole source of truth.
  service.tracks.setIsArchivedSession(sessionId => archivedSessionIdsOf(options.ctx).has(sessionId))
  // Can the session really open: if the id exists and it is not archived, but awake/resume fails,
  // the issue must be replaced and reopened. Both services may be absent (old host): when both are
  // missing, return true (= do not disturb the old reuse behavior).
  service.tracks.setSessionOpenable(async sessionId => {
    const agents = (options.ctx as { get?: (key: string) => unknown }).get?.('agents') as
      | { get?: (id: string) => unknown }
      | undefined
    if (agents?.get !== undefined) return agents.get(sessionId) !== undefined
    const query = (options.ctx as { get?: (key: string) => unknown }).get?.('sessionQuery') as
      | { readSession?: (id: string) => unknown }
      | undefined
    if (query?.readSession === undefined) return true
    try {
      return query.readSession(sessionId) !== undefined
    } catch {
      return false
    }
  })
  // A changed group name/channel label requires rewriting the issue title and **also** the session title (the sidebar shows the latter).
  service.tracks.setRenameSession((issueId, title) => {
    const sessionId = sessions.sessionOf(issueId)
    if (sessionId === undefined) {
      // The relation table has no session for this issue yet (group just created, session not started): record it, do not stay silent.
      log.logEvent('warn', 'session-retitle-skipped', `${issueId}: no session in the link table`)
      return
    }
    renameSessionTitle(options.ctx, sessionId, title, log)
  })
  // §7.2: resolving `sessionId → assistant channel` is also imp's job (integration plugins need not query the relation table).
  service.messages.setSessionResolver(sessionId => sessions.resolve(sessionId))
  // §7.1: outbound/attachment callbacks are registered by template label, one per platform.
  service.messages.setLabelOf(appId => {
    const app = service.apps.get(appId)
    return app === undefined ? undefined : service.templates.get(app.templateId)?.label
  })

  // Context injection has only one leg: handed in as **named context** when castboard creates the
  // session (the `castboard` service's `contexts.register`, same path as `castboard-task-protocol`).
  // Runtime `inject`/`pre-step` appending would duplicate it and has been removed.
  const watcher = new LinkWatcher({
    file: castboardLinkFile(config.root),
    registry: sessions,
    issueIds: () => service.tracks.allIssueIds(),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
  })

  // Lazy: integration plugins register custom channels during apply; a snapshot would exclude them from distillation forever.
  const channelsOf = (): readonly CuratorChannel[] => service.channels.curatorChannels()
  const runner = new CuratorSessionRunner({
    ctx: options.ctx,
    cwd: partnerRoot(config.root),
    protocolText: buildCuratorProtocol(),
    scaffoldDir: join(config.root, 'scaffold'),
    ...(config.curatorModel === undefined ? {} : { model: parseModel(config.curatorModel) }),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    onCompacted: () => { void runner.drop() },
  })
  const curator = new Curator({
    root: config.root,
    apps: service.apps,
    templates: service.templates,
    channels: channelsOf,
    runner,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })

  registerTools(options, service, sessions, log, remembered)

  /** Listeners registered during assembly, all unregistered on dispose. */
  const disposers: Array<() => void> = []

  // Channel/extension-block changes → rebuild the `imp_note` description (undo old registrations first)
  let toolDisposers: Array<() => void> = []
  const rebuildTools = (): void => {
    for (const dispose of toolDisposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Already disposed
      }
    }
    toolDisposers = registerTools(options, service, sessions, log, remembered)
    log.logEvent('info', 'imp-note-rebuilt', `channels=${String(service.channels.size)}`)
  }
  const offChannels = service.channels.onChange(rebuildTools)
  disposers.push(offChannels)

  // Interaction source: take castboard's `InteractionService` directly within the package.
  // **Must be lazily resolved**: at assembly time runtime is not built yet, and deciding "absent"
  // at construction would cut the whole path. No HTTP fallback — that path is blocked by DSH's
  // connection auth with 401, and polling adds latency.
  const castboardClient = options.interactionClient
    ?? (options.castboardInteractions === undefined
      ? undefined
      : deferredInteractionClient(() => options.castboardInteractions?.()))
  // Assistant session scope: resolved through imp's own tracks (the full link table also has ordinary task sessions, which must not be touched).
  const assistantSessions = (): readonly string[] => service.tracks.allIssueIds()
    .map(issueId => sessions.sessionOf(issueId))
    .filter((sessionId): sessionId is string => sessionId !== undefined)

  // Merge two sources:
  // - imp claims `user-questions/request` itself (only assistant sessions) — true regardless of who drives the turn;
  // - the pending table of castboard / agent-dsh — those sessions still go that way.
  const nativeQuestions = createNativeQuestionSource({
    sessionIds: assistantSessions,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  // Approvals have no pending projection, so imp must be the answerer itself; the result is always rejected, so racing with agent-dsh makes no difference.
  const approvalDenier = createApprovalDenier({
    sessionIds: assistantSessions,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  // Root-scope fallback: when a request is sent before the session is seen, the agent-scope listener is not mounted yet; these two catch it.
  nativeQuestions.attachGlobal(options.ctx)
  approvalDenier.attachGlobal(options.ctx)
  const interactionsClient: InteractionClient = composeInteractionClients([
    nativeQuestions.client,
    ...(castboardClient === undefined ? [] : [castboardClient]),
  ], {
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  const interactions = new InteractionBridge({
    client: interactionsClient,
    sessions,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  // Integration plugins take the interaction bridge from the service (`imp.interactions.onInteraction(...)`), consistent with the documented ImpService face.
  service.interactions = interactions

  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(() => { void run() }, ms))  /**
   * Periodic task: `setTimer` is **one-shot** (just setTimeout by default), so it must reschedule
   * itself after each run; otherwise the whole timer chain runs one tick only (hit by interaction
   * polling / curator / projection alike).
   *
   * Rescheduling happens after the timeout guard: a task that **hangs and never returns** (an
   * underlying `list()` hanging) must not pin the whole chain; when time is up, log
   * `timer-task-hung` and schedule the next tick.
   */
  let running = false
  /** Timer handles dispatched by periodic tasks: all cleared on dispose (otherwise clearTimer counts do not match in tests). */
  const timerHandles = new Set<unknown>()
  /**
   * Periodic task: automatically schedules the next tick after each run.
   *
   * `firstMs` is the initial tick delay, then one tick per `ms` — the curator runs once after
   * startup and then repeats at the interval (same meaning as castboard portrait sessions'
   * "catch up on startup + reschedule after each batch").
   */
  const every = (run: () => void | Promise<void>, ms: number, label = 'timer', firstMs: number = ms): void => {
    if (!running) return
    let handle: unknown
    handle = setTimer(() => {
      timerHandles.delete(handle)
      if (!running) return
      let settled = false
      const guard = setTimer(() => {
        timerHandles.delete(guard)
        if (settled || !running) return
        settled = true
        log.logEvent('warn', 'timer-task-hung', `${label}: 超过 ${String(ms * 2)}ms 未返回，跳过本轮`)
        every(run, ms, label)
      }, Math.max(ms * 2, 15_000))
      timerHandles.add(guard)
      void Promise.resolve()
        .then(run)
        .catch(error => {
          log.logEvent('warn', 'timer-task-failed', `${label}: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          if (settled) return
          settled = true
          clearTimer(guard)
          every(run, ms, label)
        })
    }, firstMs)
    timerHandles.add(handle)
  }
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  return {
    service,
    sessions,
    ...(interactions === undefined ? {} : { interactions }),
    /** The leg the assistant claims itself (questions/approvals), injected into castboard's InteractionService. */
    nativeInteractions: nativeQuestions.client,
    start() {
      running = true
      watcher.start()
      /**
       * Workspace title reconciliation (§4.8): DSH registers workspaces by cwd, with the directory name as the default title.
       *
       * A workspace is registered only **the first time its session runs**, later than the
       * assistant table, so the load tick often misses (test 2 got stuck here): try once immediately
       * on each load, then retry a few ticks; stop after one hit. `chainId` guarantees only one
       * retry chain at a time (when the assistant table changes repeatedly, the newer chain
       * replaces the older one).
       */
      let chainId = 0
      const syncTitles = async (): Promise<number> => {
        try {
          return await syncWorkspaceTitles(options.ctx, service, log)
        } catch (error) {
          log.logEvent('warn', 'workspace-title-failed', error instanceof Error ? error.message : String(error))
          return 0
        }
      }
      const scheduleTitleRetries = (): void => {
        const id = ++chainId
        const tick = (remaining: number): void => {
          if (remaining <= 0 || id !== chainId) return
          let handle: unknown
          handle = setTimer(() => {
            // Drop the handle as soon as it is used: on dispose only the one still waiting remains (tests count this).
            timerHandles.delete(handle)
            if (id !== chainId) return
            void syncTitles().then(renamed => {
              if (renamed === 0) tick(remaining - 1)
            })
          }, TITLE_RETRY_MS)
          timerHandles.add(handle)
        }
        tick(MAX_TITLE_RETRIES)
      }
      const offApps = service.apps.onChange(() => {
        void syncTitles()
        scheduleTitleRetries()
      })
      disposers.push(offApps)
      void syncTitles()
      scheduleTitleRetries()
      if (options.curator !== false) {
        // Distill once after startup (initial tick delay), then once per hour; `every` ensures the next tick is scheduled after each run.
        every(async () => { await curator.tick() }, config.distillIntervalMs, 'curator', config.distillFirstDelayMs)
      }
      log.logEvent('info', 'interaction-timer', `present=${String(interactions !== undefined)} ms=${String(config.interactionPollMs)}`)
      if (interactions !== undefined) {
        every(async () => {
          try {
            await interactions.poll()
          } catch (error) {
            log.logEvent('warn', 'interaction-poll-failed', error instanceof Error ? error.message : String(error))
          }
        }, config.interactionPollMs, 'interaction-poll')
      }
      if (service.projection !== undefined) {
        // `every`, not `setTimer`: the latter fires once, so the projection would be written
        // a single time (5s after start, usually before the shared library is reachable) and
        // every sub-issue status the model reads afterwards would stay stale.
        every(() => {
          void service.projection?.tick().catch(error => {
            log.logEvent('warn', 'issues-projection-failed', error instanceof Error ? error.message : String(error))
          })
        }, config.projectionIntervalMs, 'issues-projection')
      }
    },
    pollSessions: () => watcher.poll(),
    /**
     * Sync "the title this session should have" to DSH's session title.
     *
     * Why a separate entry: when the group name changes (`syncChatLabel`) the session is often
     * **not started yet**, so there is no agent at that moment; the title can only be patched once
     * the session actually runs — `agent/created` calls this.
     *
     * @param sessionId - Session id.
     * @returns Whether a sync was found and attempted.
     */
    syncSessionTitle: (sessionId: string): boolean => {
      const route = sessions.resolve(sessionId)
      if (route === undefined) return false
      const app = service.apps.get(route.appId)
      const track = service.tracks.getTrack(route.appId, route.trackId)
      if (app === undefined || track === undefined) return false
      renameSessionTitle(options.ctx, sessionId, `${app.name} - ${track.label}`, log)
      return true
    },
    taskContextsOf: (issueId) => {
      if (issueId === undefined) return []
      const found = service.tracks.trackOfIssue(issueId)
      if (found === undefined) return []
      const app = service.apps.get(found.appId)
      const label = app === undefined ? undefined : service.templates.get(app.templateId)?.label
      if (label === undefined) return []
      const sections = sectionsFor(service, { appId: found.appId, trackId: found.track.trackId, label })
      log.logEvent('info', 'task-contexts-lookup', `${issueId}: ${sections.length} sections`)
      // Pass `order` through: the same content is also used as a system prompt section (sections.register
      // in apply), and sections need a numeric order to position; when undefined, omit the field to keep old behavior.
      return sections.map(item => ({
        name: item.name,
        text: item.text,
        form: 'instructions' as const,
        ...(item.order === undefined ? {} : { order: item.order }),
      }))
    },
    syncWorkspaceTitles: () => syncWorkspaceTitles(options.ctx, service, log),
    routeOfSession: (sessionId) => {
      const route = sessions.resolve(sessionId)
      return route === undefined ? undefined : { appId: route.appId, trackId: route.trackId }
    },
    contextsOfSession: (sessionId, contextOptions) => {
      const entries = sectionsOfSession(service, sessions, sessionId)
        .map(item => ({ name: item.name, text: item.text, form: 'instructions' as const }))
      if (contextOptions?.afterCompaction !== true) return entries
      const route = sessions.resolve(sessionId)
      if (route === undefined) return entries
      const app = service.apps.get(route.appId)
      if (app === undefined) return entries
      // Take only records "from the last compaction → this compaction", clearing the interval on read; history goes to the archive.
      const messages = remembered.consume(app.libraryDir, route.trackId)
      if (messages.length === 0) return entries
      // `imp_response` is always sent by the bot itself: `bot` uses the value of <assistant bot="..."> in persona;
      // in the rare case the assistant table has no bot, fall back to appId so the assistant line is still identifiable.
      const bot = app.account.bot.trim() || route.appId
      const entry = rememberedContextEntry({ label: route.label, bot, messages })
      if (entry === undefined) return entries
      log.logEvent('info', 'imp-context-remembered',
        `${route.appId}/${route.trackId}: ${String(messages.length)} messages`)
      return insertAfterProtocol(entries, protocolSectionOf(route.label), entry)
    },
    /**
     * Ids of **assistant (IM) sessions**: resolved through imp's own tracks, not the full link table.
     *
     * The link table also has execution sessions for ordinary task cards, which do not belong to
     * imp — section patching and native question reads must not touch them. Tracks exist only on
     * assistant channels, so resolving by track issues is the exact set of assistant sessions.
     */
    sessionIds: () => service.tracks.allIssueIds()
      .map(issueId => sessions.sessionOf(issueId))
      .filter((sessionId): sessionId is string => sessionId !== undefined),
    attachInteractionBridges: (sessionId) => {
      const agentCtx = agentCtxOf(options.ctx, sessionId)
      const asked = nativeQuestions.attach(sessionId, agentCtx)
      const approval = approvalDenier.attach(sessionId, agentCtx)
      return asked || approval
    },
    tickCurator: () => curator.tick(),
    dispose() {
      running = false
      for (const handle of timerHandles) clearTimer(handle)
      timerHandles.clear()
      watcher.stop()
      nativeQuestions.dispose()
      approvalDenier.dispose()
      for (const off of disposers.splice(0)) {
        try {
          off()
        } catch {
          // Already disposed
        }
      }
      // Tool registrations must be restored too: `rebuildTools` replaces this batch on every rebuild, so dispose must undo the last one.
      for (const dispose of toolDisposers.splice(0)) {
        try {
          dispose()
        } catch {
          // Already disposed
        }
      }
      void runner.dispose()
    },
  }
}

/** Session → two named contexts (persona + protocol). */
function sectionsOfSession(
  service: ImpService,
  sessions: SessionRegistry,
  sessionId: string,
): readonly { name: string; text: string }[] {
  const route = sessions.resolve(sessionId)
  if (route === undefined) return []
  return sectionsFor(service, route)
}

/**
 * Named context for one session (assistant + channel): before → persona → protocol → after.
 *
 * The same result has two consumers: ① injection (`agents.get(sessionId).inject`); ② as **prompt
 * sections** handed to castboard's formal sessions (`StartSessionOptions.sections`), the same path
 * as its own `castboard-task-protocol`, so it is in the system prompt from the first turn and
 * comes back automatically after compaction.
 */
function sectionsFor(
  service: ImpService,
  route: { readonly appId: string; readonly trackId: string; readonly label: string },
): readonly { name: string; text: string; order?: number }[] {
  const app = service.apps.get(route.appId)
  const track = service.tracks.getTrack(route.appId, route.trackId)
  if (app === undefined || track === undefined) return []
  const label = route.label
  const labelCtx = { appId: app.appId, appName: app.name, label, libraryDir: app.libraryDir }
  const personaInput = loadPersonaContext({
    app,
    templateLabel: label,
    templateId: app.templateId,
    templateName: service.templates.get(app.templateId)?.name.zh ?? label,
    disciplineRules: readDisciplineRules(join(app.libraryDir, 'persona', 'discipline.md')),
  })
  const persona = buildPersonaXml({
    ...personaInput,
    rememberPath: rememberTrackRelative(track.trackId),
    channels: service.channels.summariesFor(labelCtx),
    blocks: service.channels.blocksFor(labelCtx),
  })
  const protocol = buildProtocolXml({
    label,
    trackId: track.trackId,
    mainIssueId: track.issueId ?? '',
    issuesPath: 'issues.json',
    disciplinePath: 'persona/discipline.md',
    extraBlocks: service.channels.protocolExtras(label, {
      app: { appId: app.appId, name: app.name, libraryDir: app.libraryDir },
    }),
  })
  const rendered = service.contexts.renderFor({
    app: { appId: app.appId, name: app.name, templateId: app.templateId, libraryDir: app.libraryDir },
    track: { trackId: track.trackId, label: track.label, ...(track.issueId === undefined ? {} : { issueId: track.issueId }) },
    issueId: track.issueId ?? '',
    now: Date.now(),
  }, label)
  return [
    ...rendered.before.map(item => ({ name: item.name, text: item.text, order: SECTION_ORDER.before })),
    { name: personaSectionOf(label), text: persona, order: SECTION_ORDER.persona },
    { name: protocolSectionOf(label), text: protocol, order: SECTION_ORDER.protocol },
    ...rendered.after.map(item => ({ name: item.name, text: item.text, order: SECTION_ORDER.after })),
  ]
}

/** Curator's static protocol: a minimal working version first (custom channel extensions come in P9). */
function buildCuratorProtocol(): string {
  return [
    '<imp_curator_protocol>',
    "<role>You distill queued notes into one assistant's libraries. You handle exactly one channel per turn.</role>",
    '<idle><rules>',
    '- Until a named context states this turn\u2019s channel (which assistant and which library), you are on standby: do nothing and end the turn.',
    '- On standby never read files, search, list directories, open queues, guess the target, call tools, or write anything.',
    '- The libraries you can see are not a task. Do not infer one from them.',
    '</rules></idle>',
    '<language><rules>',
    '- Write in the language the assistant uses with its users; do not mix languages inside one file.',
    '- Keep names, paths, commands, versions, and identifiers verbatim.',
    '</rules></language>',
    '<boundary><rules>',
    "- Write only to the paths given in this turn's target; never touch anything else.",
    '- Never modify persona/person.md: it belongs to the human.',
    '- Never modify issues.json: the host maintains it and will overwrite your edit.',
    '- Never delete the built-in section of persona/discipline.md.',
    '- Never ask the user anything. If you cannot decide, do not write.',
    '</rules></boundary>',
    '<method>Use exactly one subagent to read the batch and the existing documents; you do the summarizing. Re-read your own output before finishing.</method>',
    '<update_rules><rules>',
    '- Update existing documents in place: add new, drop stale, fix wrong; never rewrite from scratch.',
    '- Create new documents from the matching _template.md.',
    '- Read index.md before editing it; change only the entries this turn touches, leave every other row as it is.',
    '</rules></update_rules>',
    '<format><rules>',
    '- Markdown; no large verbatim quotes, no code dumps, no "I read ..." narration.',
    '- When a file is near its limit, merge before adding; never delete what the human wrote.',
    "- Keep each file's machine-readable header line intact.",
    '</rules></format>',
    '</imp_curator_protocol>',
  ].join('\n')
}

function registerTools(
  options: AssemblyOptions,
  service: ImpService,
  sessions: SessionRegistry,
  log: EventLogger,
  remembered: RememberedStore,
): Array<() => void> {
  const register = options.registerTool ?? defaultRegister(options.ctx)
  const wrap = options.wrapTool ?? (spec => spec)
  const disposers: Array<() => void> = []
  const add = (tool: unknown): void => {
    const result = register(tool)
    if (typeof result === 'function') disposers.push(result as () => void)
  }

  const response = buildImpResponseSpec({
    respond: async (sessionId, message) => {
      const route = sessions.resolve(sessionId)
      if (route === undefined) return { ok: false, error: 'no-session' }
      // §7.2: a superseded old issue no longer receives replies; better to not send than to send to the wrong place.
      const track = service.tracks.getTrack(route.appId, route.trackId)
      if (isStaleIssue(track, route.issueId)) return { ok: false, error: 'issue-rotated' }
      const result = await service.messages.deliverTo(route.label, message, route)
      // Record only what was really sent: an undelivered reply must not pose as "already told the user" after compaction.
      if (result.ok && message.remember === true && message.silent !== true) {
        const app = service.apps.get(route.appId)
        if (app === undefined) {
          log.logEvent('warn', 'remembered-app-missing', `${route.appId}/${route.trackId}`)
        } else {
          remembered.remember(app.libraryDir, route.trackId, message.text)
          log.logEvent('info', 'imp-response-remembered',
            `${route.trackId}: ${String(message.text.length)} chars`)
        }
      }
      return result
    },
  })
  add(wrap(response))

  const note = buildImpNoteSpec({
    resolveSession: sessionId => {
      const route = sessions.resolve(sessionId)
      if (route === undefined) return undefined
      const track = service.tracks.getTrack(route.appId, route.trackId)
      return {
        appId: route.appId,
        trackId: route.trackId,
        ...(track?.issueId === undefined ? {} : { issueId: track.issueId }),
      }
    },
    isChannelAllowed: (channel, appId) => {
      const app = service.apps.get(appId)
      if (app === undefined) return false
      const label = service.templates.get(app.templateId)?.label
      if (label === undefined) return false
      return service.channels.allows(channel, label)
    },
    append: input => appendNote(service.config.root, input.appId, input.entry),
    channelLines: () => [
      ...defaultChannels().map(item => `- ${item.id}: ${item.guidance.slice(0, 80)}`),
      ...service.channels.toolLines(),
    ],
  })
  add(wrap(note))
  log.logEvent('info', 'tools-registered', 'imp_response, imp_note')
  return disposers
}

function defaultRegister(ctx: unknown): (tool: unknown) => unknown {
  return tool => {
    const face = ctx as { tools?: { register?: (value: unknown) => unknown } } | undefined
    return face?.tools?.register?.(tool)
  }
}

function parseModel(value: string): { provider: string; model: string } | undefined {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}
