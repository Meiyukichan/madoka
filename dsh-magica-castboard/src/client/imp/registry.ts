/**
 * IM 接入方面板注册表（client 半侧）。
 *
 * 各 IM 插件在自己的 client bundle 里调用 `registerAssistantPanel()`（或全局
 * `__IMP_REGISTER_ASSISTANT__`），把「右侧面板组件」注册给 imp 的「我的助手」页。
 *
 * @module @meiyukichan/dsh-magica-imp/client/registry
 */

import type * as React from 'react'

export interface AssistantPanelMeta {
  /** 左侧列表显示名（已本地化）。 */
  readonly title: string
  /** 可选说明。 */
  readonly subtitle?: string
  /** 头像字（缺省取 title 首字）。 */
  readonly avatar?: string
}

export type AssistantPanelComponent = (props: { readonly t: (key: string) => string }) => React.ReactElement

export interface AssistantEntry {
  readonly id: string
  readonly meta: AssistantPanelMeta
  readonly component: AssistantPanelComponent
}

export interface AssistantRegistry {
  readonly entries: readonly AssistantEntry[]
  subscribe(listener: () => void): () => void
  register(id: string, meta: AssistantPanelMeta, component: AssistantPanelComponent): () => void
}

const REGISTRY = '__IMP_ASSISTANT_REGISTRY__'
const REGISTER = '__IMP_REGISTER_ASSISTANT__'

interface MutableRegistry {
  readonly entries: AssistantEntry[]
  readonly listeners: Set<() => void>
}

function state(): MutableRegistry {
  const scope = globalThis as Record<string, unknown>
  let value = scope[REGISTRY] as MutableRegistry | undefined
  if (value === undefined) {
    value = { entries: [], listeners: new Set() }
    scope[REGISTRY] = value
  }
  return value
}

/** 安装全局注册入口（幂等）；返回卸载函数。 */
export function installAssistantRegistry(): () => void {
  const scope = globalThis as Record<string, unknown>
  const existing = scope[REGISTER]
  if (typeof existing === 'function') return () => undefined

  const register = (id: string, meta: AssistantPanelMeta, component: AssistantPanelComponent): (() => void) => {
    const registry = state()
    const entry: AssistantEntry = { id, meta, component }
    // 同一 id 只保留一个（apply 可能因 HMR/重载执行多次）。
    const existing = registry.entries.findIndex(item => item.id === id)
    if (existing >= 0) registry.entries.splice(existing, 1, entry)
    else registry.entries.push(entry)
    for (const listener of registry.listeners) listener()
    return () => {
      const index = registry.entries.indexOf(entry)
      if (index >= 0) registry.entries.splice(index, 1)
      for (const listener of registry.listeners) listener()
    }
  }
  scope[REGISTER] = register
  // 接入方的 client 可能先于 imp 加载：装载时把挂起队列补注册。
  const pending = scope['__IMP_ASSISTANT_PENDING__'] as Array<[string, AssistantPanelMeta, AssistantPanelComponent]> | undefined
  if (Array.isArray(pending)) {
    for (const [id, meta, component] of pending.splice(0)) register(id, meta, component)
  }
  return () => {
    if (scope[REGISTER] === register) delete scope[REGISTER]
  }
}

export function assistantRegistry(): AssistantRegistry {
  return {
    get entries() { return state().entries },
    subscribe(listener) {
      state().listeners.add(listener)
      return () => { state().listeners.delete(listener) }
    },
    register: (id, meta, component) => {
      const register = (globalThis as Record<string, unknown>)[REGISTER] as
        ((id: string, meta: AssistantPanelMeta, component: AssistantPanelComponent) => () => void) | undefined
      if (register === undefined) throw new Error('imp assistant registry is not installed')
      return register(id, meta, component)
    },
  }
}
