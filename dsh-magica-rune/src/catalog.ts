/**
 * Catalog HTTP: `GET /rune-ability/catalog`.
 *
 * Why HTTP instead of Typert Remote: `ctx.remote.<ns>` requires Typert output (`@Remote`
 * decorators + codegen), which is a monorepo-internal capability; this package lives outside the
 * repo, and `webServer.register` is a public, stable native API in the Service catalog
 * (`packages/host/webserver/src/index.ts:42-48, 160-173`) with no codegen dependency.
 * Config read/write is not reinvented — we use the shell's generated `ctx.remote.settings` directly.
 *
 * Data source notes:
 * - `tools` comes from `state.internalTools` (the snapshot **before restrict**, grow-only).
 *   `tools.schemas()` cannot be used (with no argument it only covers the global layer and misses
 *   tools a preset mounts on the agent plane).
 * - `skills` is two-stage: the global layer supplies the original description, then the agent
 *   layer and a local cache are layered in (only presets have a local provider;
 *   `snapshot({scope:undefined})` cannot see preset skills).
 * @module dsh-magica-rune/catalog
 */

import type {
  DshAgent, DshContext, DshSkills, DshWorkspace, DshWorkspaceRegistry, SkillSummary,
  AgentCreatedPayload,
} from './shared/dsh.ts'
import type { GuardState } from './state.ts'
import { CATALOG_PATH, ABILITY_NS } from './namespace.ts'
import { sendJson, sendMethodNotAllowed } from './router.ts'
import { PANEL_PLUGINS, effectivePanelDisabled, healPanelDependencies, readPanelOverrides, resolvePatchPath, writePanelOverride } from './panels.ts'

/** Official UI plugin switches (read/write the profile's cordis.patch.yml). */
const PANEL_PATH = '/rune-ability/panels'

/** In-memory channel for live threshold changes from the settings page (no disk write; the client persists it later, merged). */
const NUDGE_PATH = '/rune-ability/nudge'

/** Timeout for a single snapshot stage so a hung provider cannot stall the request. */
const SNAPSHOT_TIMEOUT_MS = 2000

export function installCatalog(ctx: DshContext, state: GuardState): () => void {
  // Remember live agents: a snapshot's scope needs an agent instance.
  const liveAgents = new Map<string, DshAgent>()

  const disposeListeners = ctx.effect(() => {
    const offCreated = ctx.on('agent/created', (...args: unknown[]) => {
      const payload = args[0] as AgentCreatedPayload
      if (payload?.agent !== undefined) liveAgents.set(String(payload.agent.id), payload.agent)
    })
    const offDisposed = ctx.on('agent/disposed', (...args: unknown[]) => {
      const payload = args[0] as { agent?: DshAgent }
      if (payload?.agent !== undefined) liveAgents.delete(String(payload.agent.id))
    })
    return () => { offCreated(); offDisposed(); liveAgents.clear() }
  }, 'dsh-magica-rune: catalog agents')

  const disposeRoute = ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CATALOG_PATH,
    async handler(req, res) {
      if (req.method !== 'GET') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      try {
        // On read, **refresh** the tool snapshot to take the union of "global layer ∪ all live
        // agent views":
        // - Global layer: the no-argument `tools.schemas()` view, covering tools dsh-base mounts
        //   directly; it also lists something right after process start with no agents yet
        //   (otherwise the settings page would be empty).
        // - Each live agent: adds tools the **agent preset** mounts on its own plane. Different
        //   presets have different tool sets (e.g. creation mode has `cordis_inspect_*` /
        //   `plugin_manager`), so we must iterate all live agents, not just one — otherwise
        //   switching presets would show missing tools on the page.
        // Snapshot semantics are grow-only, so names removed by restrict never disappear from
        // existing entries.
        state.updateInternalTools(readTools(ctx))
        for (const agent of liveAgents.values()) state.updateInternalTools(readTools(ctx, agent))
        // Fallback: tools disabled in config but invisible in the current view (empty snapshot after remount / removed by a mask)
        state.updateInternalTools(state.allDeniedNames().map(name => ({ name, description: '' })))

        const payload = {
          ns: ABILITY_NS,
          // Protected names (`toolProtected`) are **not sent**: the UI should never show a switch
          // that does nothing when clicked. The typical example is `run_code` — in ptc mode it
          // does appear in `tools.schemas(agent)` (`packages/core/tools/src/index.ts:1215-1217`
          // inserts it outside ability filtering), but guard lets it pass and restrict skips it,
          // so it is not a toggleable ability.
          tools: [...state.internalTools.values()]
            .filter(entry => !state.policy.toolProtected(entry.name))
            .sort((a, b) => a.name.localeCompare(b.name)),
          skills: await collectSkills(ctx, state, firstAgent(liveAgents)),
          workspaces: collectWorkspaces(ctx),
          // Lists are still sent: the builtin badge and the UI's secondary filtering both need them
          builtinDisabled: [...state.policy.builtinTool].sort(),
          nonDisableable: [...state.policy.toolNonDisableable],
          skillNonDisableable: [...state.policy.skillNonDisableable],
        }
        sendJson(res, 200, payload)
      } catch (error) {
        ctx.logger.warn(`[rune] catalog failed: ${String(error)}`)
        if (!res.headersSent) sendJson(res, 500, { error: 'catalog failed' })
      }
    },
  }), 'dsh-magica-rune: catalog route')

  // Threshold change from the settings page: memory only, affecting the next count immediately;
  // the client persists it later, merged.
  const disposeNudgeRoute = ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: NUDGE_PATH,
    async handler(req, res) {
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      try {
        let raw = ''
        for await (const chunk of req) {
          raw += String(chunk)
          if (raw.length > 4096) throw new Error('body too large')
        }
        const parsed = (raw === '' ? {} : JSON.parse(raw)) as { everyToolCalls?: unknown }
        const parsedValue = Number(parsed.everyToolCalls)
        if (!Number.isFinite(parsedValue)) throw new Error('everyToolCalls must be a number')
        state.nudgeEvery = Math.min(100, Math.max(1, Math.round(parsedValue)))
        sendJson(res, 200, { ok: true, everyToolCalls: state.nudgeEvery })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error) })
      }
    },
  }), 'dsh-magica-rune: nudge route')

  // Official UI plugin switches: GET reads profile overrides, POST writes one { id, disabled } row.
  const disposePanelRoute = ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PANEL_PATH,
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendMethodNotAllowed(res, 'GET, POST')
        return
      }
      const patchPath = resolvePatchPath(ctx as unknown as { get?: (name: string) => unknown })
      if (patchPath === undefined) {
        sendJson(res, 500, { ok: false, error: 'profile patch path not resolvable' })
        return
      }
      try {
        if (req.method === 'GET') {
          // Opportunistic self-heal: if a provider is disabled while a dependent is not, add one to avoid pending on next startup.
          healPanelDependencies(patchPath)
          const overrides = readPanelOverrides(patchPath)
          sendJson(res, 200, {
            ok: true,
            patchPath,
            plugins: PANEL_PLUGINS.map(plugin => ({
              id: plugin.id,
              label: plugin.label,
              hint: plugin.hint,
              disabled: effectivePanelDisabled(plugin.id, overrides),
            })),
          })
          return
        }
        let raw = ''
        for await (const chunk of req) {
          raw += String(chunk)
          if (raw.length > 4096) throw new Error('body too large')
        }
        const parsed = (raw === '' ? {} : JSON.parse(raw)) as { id?: unknown; enabled?: unknown }
        const id = typeof parsed.id === 'string' ? parsed.id : ''
        if (!PANEL_PLUGINS.some(plugin => plugin.id === id)) throw new Error('unknown plugin id: ' + id)
        if (typeof parsed.enabled !== 'boolean') throw new Error('enabled must be boolean')
        writePanelOverride(patchPath, id, parsed.enabled)
        const overrides = readPanelOverrides(patchPath)
        sendJson(res, 200, { ok: true, id, disabled: effectivePanelDisabled(id, overrides) })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error) })
      }
    },
  }), 'dsh-magica-rune: panels route')

  return () => { disposeRoute(); disposeNudgeRoute(); disposePanelRoute(); disposeListeners() }
}

function firstAgent(agents: Map<string, DshAgent>): DshAgent | undefined {
  for (const agent of agents.values()) return agent
  return undefined
}

/** Tools visible to an agent (global-layer view when the agent is omitted). */
function readTools(ctx: DshContext, agent?: DshAgent): Array<{ name: string; description: string }> {
  try {
    const schemas = agent === undefined ? (ctx.tools.schemas() ?? []) : (ctx.tools.schemas(agent) ?? [])
    return schemas.map(schema => ({
      name: String(schema.name),
      description: schema.description ?? '',
    }))
  } catch {
    return []
  }
}

export async function collectSkills(
  ctx: DshContext, state: GuardState, agent: DshAgent | undefined,
): Promise<Array<{ name: string; description: string; source?: string }>> {
  const skills = ctx.get<DshSkills>('skills')
  if (skills === undefined) return []

  // cwd must be passed to the provider: the project-level skill provider enumerates only by cwd
  // (`SkillLookupOptions.cwd`, `packages/skill/skill/src/index.ts:102-108`); the official
  // `tool-skill` passes it the same way (`:222`
  // `snapshot({ cwd: agent.session.header.cwd, signal, scope: agent })`).
  // Without it, these skills **never appear** in the catalog (not "appear later").
  let cwd: string | undefined
  try {
    cwd = agent?.session?.header?.cwd
  } catch {
    cwd = undefined
  }
  const lookup = cwd === undefined || cwd === '' ? {} : { cwd }

  // ① Global layer: take the original description (not shadowed by the agent layer into a placeholder)
  const globalSnapshot = await snapshotOrUndefined(skills, lookup)
  if (globalSnapshot !== undefined) state.updateSkillDesc(globalSnapshot)

  // ② Agent layer: add items found by preset providers that are missing from the global view
  const scopedSnapshot = agent === undefined
    ? undefined
    : await snapshotOrUndefined(skills, { scope: agent, ...lookup })
  if (scopedSnapshot !== undefined) state.updateSkillDesc(scopedSnapshot)

  // ③ Merge: global wins (original desc), agent fills gaps, finally fill in shadowed ones from the local cache
  const merged = new Map<string, { name: string; description: string; source?: string }>()
  for (const summary of globalSnapshot ?? []) merged.set(summary.name, toEntry(summary))
  for (const summary of scopedSnapshot ?? []) if (!merged.has(summary.name)) merged.set(summary.name, toEntry(summary))
  for (const [name, entry] of state.skillDescCache) if (!merged.has(name)) merged.set(name, entry)
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
}

async function snapshotOrUndefined(
  skills: DshSkills, options: { scope?: object; cwd?: string },
): Promise<SkillSummary[] | undefined> {
  try {
    // If a concurrent revision happens during collection, `complete === false`; this round still
    // uses the available results, and the next pre-step snapshot self-heals (the skill registry's
    // pull + digest mechanism).
    const snapshot = await skills.snapshot({ ...options, signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS) })
    return snapshot.skills
  } catch {
    return undefined
  }
}

function toEntry(summary: SkillSummary): { name: string; description: string; source?: string } {
  return {
    name: summary.name,
    description: summary.description ?? '',
    ...(summary.source === undefined ? {} : { source: summary.source }),
  }
}

function collectWorkspaces(ctx: DshContext): Array<{ id: string; title: string; path: string }> {
  const registry = ctx.get<DshWorkspaceRegistry>('workspaceRegistry')
  if (registry === undefined) return []
  try {
    return registry.list().map((workspace: DshWorkspace) => ({
      id: String(workspace.id),
      title: workspace.title ?? workspace.path,
      path: workspace.path,
    }))
  } catch {
    return []
  }
}
