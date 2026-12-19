/**
 * Client-side entry: registers dictionaries / styles / controller and mounts the settings page on `settings.section`.
 *
 * Contract: `inject` lists Cordis service names; components never touch ctx, `t` is injected by the slot's `locale: NS`,
 * and live state is derived through the slot's `inject` (hooks).
 * @module dsh-magica-pwa/client
 */
import type { Context } from '@deepseek-ai/cordis'

import type { PwaSettings } from '../shared.ts'
import { PwaDesktopController } from './controller.ts'
import { en, NS, zh } from './locales.ts'
import { setupNavIcon } from './nav-icon.ts'
import { PwaDesktopSection } from './PwaDesktopSection.tsx'
import { installStyles } from './styles.ts'

/** Cordis service dependencies. */
export const inject = ['slots', 'locale']

interface ClientContextLike {
  readonly slots: {
    inject(key: string, callback: () => unknown): unknown
    register(options: Record<string, unknown>, component: unknown): unknown
  }
  readonly locale: {
    bind(ns: string): (key: string, params?: Record<string, string | number>) => string
    register(ns: string, dicts: Record<'zh' | 'en', Record<string, string>>): () => void
  }
  effect(callback: () => (() => void) | void, label?: string): void
}

export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContextLike
  const t = client.locale.bind(NS)
  const controller = new PwaDesktopController()

  client.effect(() => client.locale.register(NS, { zh, en }), 'dsh-magica-pwa: dictionaries')
  client.effect(() => setupNavIcon(() => t('nav')), 'dsh-magica-pwa: nav icon')
  client.effect(() => installStyles(), 'dsh-magica-pwa: styles')
  client.effect(() => () => { controller.dispose() }, 'dsh-magica-pwa: controller')

  // order 30: comes after settings' general(0) / models(10) / plugins(15) / ability(17) / agent-presets(20).
  client.slots.inject('settings.section', () => client.slots.register({
    name: 'settings.section',
    id: 'pwa-desktop',
    order: 30,
    label: () => t('nav'),
    locale: NS,
    inject: () => ({
      hooks: { settings: controller.store },
      load: () => controller.load(),
      update: (patch: Partial<PwaSettings>) => controller.update(patch),
        save: () => controller.save(),
        discard: () => controller.discard(),
    }),
  }, PwaDesktopSection))
}
