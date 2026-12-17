/**
 * client 半侧入口：注册字典 / 样式 / 控制器，并把设置页挂到 `settings.section`。
 *
 * 契约：`inject` 写 Cordis 服务名；组件不接触 ctx，`t` 由 slot 的 `locale: NS` 注入，
 * 活动状态由 slot 的 `inject`（hooks）派生。
 * @module dsh-magica-pwa/client
 */
import type { Context } from '@deepseek-ai/cordis'

import type { PwaSettings } from '../shared.ts'
import { PwaDesktopController } from './controller.ts'
import { en, NS, zh } from './locales.ts'
import { setupNavIcon } from './nav-icon.ts'
import { PwaDesktopSection } from './PwaDesktopSection.tsx'
import { installStyles } from './styles.ts'

/** Cordis 服务依赖。 */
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

  // order 30：落在 settings 的 general(0) / models(10) / plugins(15) / ability(17) / agent-presets(20) 之后。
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
