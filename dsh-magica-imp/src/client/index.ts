/**
 * imp 设置页（client 半侧）：「设置 → 我的助手」。
 *
 * 契约（AGENTS.md 四）：
 * - `inject` 写 Cordis **服务名**；slot 注册声明 `locale: NS`，组件自动拿到 `t`；
 * - 组件不接触 ctx，也不自行订阅 locale；
 * - 样式在工厂执行期注入一次（带 `data-plugin`，卸载/HMR 由模块系统回收），见 `./styles.ts`。
 *
 * 数据暂为静态清单，后续接 host 侧 IntegrationRegistry。
 *
 * @module @meiyukichan/dsh-magica-imp/client
 */

import { AssistantsSection } from './AssistantsSection.tsx'
import { installAssistantRegistry } from './registry.ts'
import { installStyles } from './styles.ts'

export const name = 'dsh-magica-imp-client'
export const inject = ['slots', 'locale']

/**
 * The minimal client-context surface this entry touches. Declared locally because
 * the client half is bundled by esbuild and carries no published slot typings.
 */
interface ClientContextLike {
  effect(callback: () => unknown, label?: string): unknown
  readonly slots: {
    inject(key: string, callback: () => unknown): unknown
    register(options: Record<string, unknown>, component: unknown): unknown
  }
  readonly locale: {
    bind(ns: string): (key: string) => string
    register(ns: string, dicts: Record<'zh' | 'en', Record<string, string>>): () => void
  }
}

const NS = 'imp.assistants'

const zh = {
  title: '我的助手',
  subtitle: '每个 IM 助手一个标签页，内容由插件自己提供。',
  online: '{count} 个接入方',
  empty: '还没有 IM 插件注册助手面板。',
} as const

const en: Record<keyof typeof zh, string> = {
  title: 'My Assistants',
  subtitle: 'One tab per IM assistant, with content provided by the plugin itself.',
  online: '{count} integration(s)',
  empty: 'No IM plugin has registered an assistant panel yet.',
}

/**
 * Mount the assistants settings section.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContextLike): void {
  const uninstallStyles = installStyles()
  const uninstallRegistry = installAssistantRegistry()
  ctx.effect(() => () => { uninstallStyles(); uninstallRegistry() }, 'dsh-magica-imp: resources')

  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-magica-imp: locale')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'imp-assistants',
    order: 21,
    // 标签函数每次投影重读，跟随当前语言。
    label: () => t('title'),
    locale: NS,
  }, AssistantsSection))
}
