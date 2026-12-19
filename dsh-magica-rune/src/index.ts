/**
 * Host entry: the two ability-management channels plus the catalog HTTP route.
 *
 * Assembly order and rationale are in docs/design/02 §11. In short: fill `state` first, then
 * install the mount points in the order "workspace index → skill shadowing → restrict → guard →
 * catalog", and let a single `loader/volatile-update` channel drive all remounts; every side
 * effect is collected in one `ctx.effect`.
 * @module dsh-magica-rune
 */

import type { DshContext } from './shared/dsh.ts'
import { Config, readConfig, type Config as RuneConfig } from './config.ts'
import { ABILITY_NS } from './namespace.ts'
import { GuardState } from './state.ts'
import { installWorkspaceIndex } from './workspace.ts'
import { installGuard } from './guard.ts'
import { installRestrict } from './restrict.ts'
import { installSkillGate } from './skill-gate.ts'
import { installCatalog } from './catalog.ts'
import { registerBuiltinSkill } from './builtin-skill.ts'
import { installNudge, type NudgeContext, type NudgeOptions } from './nudge.ts'

export { Config }
export type { RuneConfig }
export { ABILITY_NS } from './namespace.ts'

/** Plugin name (must match `name` in package.json; the loader uses it to locate the package). */
export const name = 'dsh-magica-rune'

/**
 * Hard dependencies: the gate cannot work without these three.
 * `settings` / `skills` / `workspaceRegistry` / `agents` are optional via `ctx.get` and degrade gracefully.
 */
export const inject = ['tools', 'webServer', 'systemPrompt']

/** Turn off the large auto-generated form for this entry on the Plugins page (we have our own page). */
function installSettingsSelfCheck(ctx: DshContext): void {
  ctx.inject(['settings'], (child) => {
    child.effect(() => {
      try {
        const settings = child.get<{
          describe(): Array<{ ns: string }>
          configure(presentation: { auto?: boolean }, owner: unknown): () => void
        }>('settings')
        if (settings === undefined) return () => {}
        const found = settings.describe().some(descriptor => descriptor.ns === ABILITY_NS)
        if (!found) {
          ctx.logger.warn(
            `[rune] settings namespace "${ABILITY_NS}" not found; the ability page cannot persist. `
            + `Check that cordis.patch.yml inserts this package with id "${ABILITY_NS}".`,
          )
        }
        return settings.configure({ auto: false }, ctx.fiber)
      } catch (error) {
        ctx.logger.warn(`[rune] settings self-check failed: ${String(error)}`)
        return () => {}
      }
    }, 'dsh-magica-rune: settings self-check')
  })
}

/** Clamp the configured threshold to 1..100 (out of range or non-numeric becomes 15). */
function seedNudge(value: number): number {
  if (!Number.isFinite(value)) return 15
  return Math.min(100, Math.max(1, Math.round(value)))
}

export function apply(ctx: DshContext, config: RuneConfig): void {
  const state = new GuardState()

  // 0) Optional: settings self-check + disable the auto-generated form
  installSettingsSelfCheck(ctx)

  // 0b) Built-in skill: register in the **global layer** (registerProvider; list only returns
  //      catalog rows, get reads from disk). Do this first: it is unrelated to the gate and only
  //      warns on failure, so it cannot affect any of the steps below.
  const builtinSkill = registerBuiltinSkill(ctx)

  // 1) Seed: give state its lists and gates first; otherwise the first guard call sees an empty set
  const bootstrap = readConfig(config)
  state.sync(bootstrap)
  state.nudgeEvery = seedNudge(bootstrap.nudge.everyToolCalls)

  // 2) Workspace index (guard depends on agentWorkspace)
  const workspaceIndex = installWorkspaceIndex(ctx, state)

  // 3) Two advisory channels: create their handles first; the watch closure below reads them by reference
  const skillGate = installSkillGate(ctx, state)
  const restrict = installRestrict(ctx, state)

  // 4) Primary channel (global layer, authoritative)
  const guard = installGuard(ctx, state)

  // 5) Catalog HTTP
  const catalog = installCatalog(ctx, state)

  // 5b) "Repeated tool calls with no text output" nudge: counted per session, subagents skipped.
  //     Unrelated to the gate chain; install failure only warns and does not affect ability management.
  // Options use getters: after everyToolCalls changes on the general settings page, the next count
  // uses the new value without a restart.
  const nudgeOptions = (): NudgeOptions => {
    const value = readConfig(config).nudge
    return {
      plugin: name,
      section: 'rune-nudge',
      // Read the threshold from the **in-memory value**: one click on the settings page changes
      // the next count immediately, without waiting for config persistence.
      everyToolCalls: state.nudgeEvery,
      remindEvery: Math.max(1, state.nudgeEvery),
      skipSubagents: value.skipSubagents,
    }
  }
  if (readConfig(config).nudge.enabled) {
    try {
      installNudge(ctx as unknown as NudgeContext, nudgeOptions)
    } catch (error) {
      ctx.logger.warn(`[rune] nudge install failed: ${String(error)}`)
    }
  }

  // 6) Hot config update: one channel drives all remounts
  const watch = ctx.effect(() => ctx.on('loader/volatile-update', () => {
    try {
      state.sync(readConfig(config))
      restrict.refresh()
      skillGate.refresh()
    } catch (error) {
      ctx.logger.warn(`[rune] volatile update failed: ${String(error)}`)
    }
  }), 'dsh-magica-rune: config watch')

  // 7) Unified teardown
  ctx.effect(() => () => {
    watch()
    catalog()
    guard()
    restrict.dispose()
    skillGate.dispose()
    workspaceIndex()
    builtinSkill()
  }, 'dsh-magica-rune: teardown')
}
