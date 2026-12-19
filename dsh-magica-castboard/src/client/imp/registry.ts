/**
 * IM integration panel registry (client side).
 *
 * Each IM plugin calls `registerAssistantPanel()` in its own client bundle (or the global
 * `__IMP_REGISTER_ASSISTANT__`) to register its "right-side panel component" with imp's
 * "My Assistants" page.
 *
 * @module @meiyukichan/dsh-magica-imp/client/registry
 */

import type * as React from 'react'

export interface AssistantPanelMeta {
  /** Display name in the left list (localized). */
  readonly title: string
  /** Optional description. */
  readonly subtitle?: string
  /** Avatar letters (defaults to the first character of title). */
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

/** Install the global registration entry (idempotent); returns an uninstall function. */
export function installAssistantRegistry(): () => void {
  const scope = globalThis as Record<string, unknown>
  const existing = scope[REGISTER]
  if (typeof existing === 'function') return () => undefined

  const register = (id: string, meta: AssistantPanelMeta, component: AssistantPanelComponent): (() => void) => {
    const registry = state()
    const entry: AssistantEntry = { id, meta, component }
    // Keep only one entry per id (apply may run multiple times due to HMR/reload).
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
  // An integrator's client may load before imp: flush the pending queue on install.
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
