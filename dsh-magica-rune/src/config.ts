/**
 * Plugin Config schema (**replaces** the 0.1.2 `settings.register(ns, schema)` approach).
 *
 * Five volatile fields, all required (otherwise settings cannot write them,
 * `packages/settings/settings/src/index.ts:385-389`; and a config change remounts the plugin):
 * - `tools` / `skills`: user enable/disable switches (global + per workspace)
 * - `builtinDisabled` / `nonDisableable` / `skillNonDisableable`: three built-in lists
 *
 * ⚠️ `.volatile()` **must not** appear inside a dict / array
 * (`vendor/schemastery/src/index.ts:488-509`), so:
 * - marking a fixed-path object/array as a whole with `.volatile()` is **legal**;
 * - but the **values** of `tools.workspaces` (a dict) must not be marked volatile.
 * @module dsh-magica-rune/config
 */

import z from '@deepseek-ai/schemastery'
import type { VolatileRef } from './shared/dsh.ts'
import type { ReadonlyAbilityKindSettings } from './shared/ability.ts'
import {
  DEFAULT_SKILL_NON_DISABLEABLE,
  DEFAULT_TOOL_BUILTIN_DISABLED,
  DEFAULT_TOOL_NON_DISABLEABLE,
} from './policy.ts'

/** One layer (no volatile marker — it may live inside a dict). */
const layer = () => z.object({
  disabled: z.array(z.string()).default([]),
  enabled: z.array(z.string()).default([]),
})

/** One kind: volatile is applied to the object at this fixed path. */
const kind = () => z.object({
  global: layer().default({ disabled: [], enabled: [] }),
  workspaces: z.dict(layer()).default({}),
}).default({ global: { disabled: [], enabled: [] }, workspaces: {} }).volatile()

export interface Config {
  tools: VolatileRef<ReadonlyAbilityKindSettings>
  skills: VolatileRef<ReadonlyAbilityKindSettings>
  builtinDisabled: VolatileRef<string[]>
  nonDisableable: VolatileRef<string[]>
  skillNonDisableable: VolatileRef<string[]>
  /**
       * Logger names to silence (info only; warn/error are unchanged).
       * By default this silences llm-deepseek-account's "model listing … loaded N model(s)" —
       * that line is info, but it is printed on every startup and is noise.
       */
  /** "Repeated tool calls with no text output" nudge (volatile: editable live on the settings page). */
  nudge: VolatileRef<NudgeConfig>
}

/** Shape of the nudge configuration. */
export interface NudgeConfig {
  /** When off, no counting and no reminders at all. */
  enabled: boolean
  /** How many consecutive tool calls trigger one reminder (default 15). */
  everyToolCalls: number
  /** How many more calls after the last reminder before another is allowed (default 15). */
  remindEvery: number
  /** Do not remind for subagents (including forks). */
  skipSubagents: boolean
}

/** List field: the array as a whole is volatile (fixed path, legal). */
const nameList = (defaults: readonly string[]) => z.array(z.string()).default([...defaults]).volatile()

export const Config: z<Config> = z.object({
  tools: kind(),
  skills: kind(),
  builtinDisabled: nameList(DEFAULT_TOOL_BUILTIN_DISABLED),
  nonDisableable: nameList(DEFAULT_TOOL_NON_DISABLEABLE),
  skillNonDisableable: nameList(DEFAULT_SKILL_NON_DISABLEABLE),
  // Mark the whole block volatile: the general settings page must be able to change everyToolCalls
  // immediately (settings.update only writes volatile fields).
  nudge: z.object({
    enabled: z.boolean().default(true),
    everyToolCalls: z.number().default(15),
    remindEvery: z.number().default(15),
    skipSubagents: z.boolean().default(true),
  }).default({ enabled: true, everyToolCalls: 15, remindEvery: 15, skipSubagents: true }).volatile(),
}) as unknown as z<Config>

/** Take an immutable snapshot from the live config. */
export function readConfig(config: Config): {
  tools: ReadonlyAbilityKindSettings
  skills: ReadonlyAbilityKindSettings
  builtinDisabled: readonly string[]
  nonDisableable: readonly string[]
  skillNonDisableable: readonly string[]
  nudge: Readonly<NudgeConfig>
} {
  return {
    tools: config.tools.get(),
    skills: config.skills.get(),
    builtinDisabled: config.builtinDisabled.get(),
    nonDisableable: config.nonDisableable.get(),
    skillNonDisableable: config.skillNonDisableable.get(),
    nudge: config.nudge.get(),
  }
}
