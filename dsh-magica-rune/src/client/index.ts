/**
 * Client-side apply: register dictionaries, nav icon, controller, and settings page.
 *
 * Key contract (docs/design/03):
 * - `export const inject` lists **Cordis service names** (not package names);
 * - slot registration declares `locale: NS` → components get `t` automatically, **no locale
 *   subscription inside components**;
 * - view state goes through the `store:` seat (`defineStore` factory), data + write-back go
 *   through the `inject` hooks;
 * - `order: 17` sits between "Plugins" (15) and "Agent presets" (20).
 * @module dsh-magica-rune/client
 */

import type { DshContextLike } from './face.ts'
import { en, NS, zh } from './locales.ts'
import { createAbilityViewStore } from './store.ts'
import { AbilityController } from './controller.ts'
import { setupNavIcon } from './nav-icon.ts'
import { installStyles } from './styles.ts'
import { AbilitySection } from './AbilitySection.tsx'
import { NudgeSettingController } from './nudge-setting.ts'
import { ABILITY_NS } from '../namespace.ts'

/** Cordis service dependencies (`remote.settings` is a valid service name). */
export const inject = ['slots', 'locale', 'remote', 'remote.settings']

export function apply(ctx: DshContextLike): void {
  // Styles are injected once when the factory runs (with data-plugin; unload/HMR reclamation is handled by the module system)
  installStyles()

  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-magica-rune: dictionaries')
  ctx.effect(() => setupNavIcon(() => t('nav')), 'dsh-magica-rune: nav icon')

  const controller = new AbilityController(ctx)
  const nudge = new NudgeSettingController(ctx)
  void nudge.load()

  // External change push + reconnect refresh (`revision` skips the update from our own just-finished write)
  ctx.effect(() => {
    const disposers = [
      ctx.remote.$on('settings/document-updated', (...args: never[]) => {
        if (args[0] !== ABILITY_NS) return
        if (args[1] === controller.revision) return
        void controller.load(true)
      }),
      ctx.on('connection/reset', () => { void controller.load(true) }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'dsh-magica-rune: settings invalidations')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'ability',
    order: 17,
    // SlotLabel = string | (() => string); the thunk re-reads on each projection → follows the current language
    label: () => t('nav'),
    locale: NS,
    // Root scope uses the factory form: one instance per entry
    store: createAbilityViewStore,
    inject: () => ({
      // nudgeEvery uses the **same** controller store (created once in apply), so switching tabs,
      // remounting, or even a full-page reprojection never loses a threshold the user just changed.
      hooks: { ability: controller.store, nudgeEvery: nudge.store },
      setEveryToolCalls: (value: number) => nudge.setEveryToolCalls(value),
      load: (silent?: boolean) => controller.load(silent),
      toggle: (
        kind: 'tools' | 'skills', name: string, scope: 'global' | 'workspace', workspaceId?: string,
      ) => controller.toggle(kind, name, scope, workspaceId),
      toggleBatch: (
        kind: 'tools' | 'skills', names: readonly string[],
        scope: 'global' | 'workspace', workspaceId?: string,
      ) => controller.toggleBatch(kind, names, scope, workspaceId),
    }),
  }, AbilitySection))

}

