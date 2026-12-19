/**
 * Test doubles: minimal ctx / ServerResponse / IncomingMessage.
 * @module dsh-magica-spellbook/tests/helpers/fake
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

export interface FakeCtx {
  get(name: string): unknown
  on(event: string, listener: (...args: any[]) => unknown, options?: { prepend?: boolean; global?: boolean }): () => void
  effect(callback: () => unknown, label?: string): () => void
  emit(event: string, ...args: unknown[]): void
  /** Call the first listener and return its return value (tests the waterfall's pending Promise). */
  invoke(event: string, ...args: unknown[]): unknown
  listenerCount(event: string): number
  /** Options of each `on()` registration on an event (in registration order). */
  listenerOptions(event: string): Array<{ prepend?: boolean; global?: boolean } | undefined>
  effects(): number
  /** Simulate cordis fiber unload: run and clear all effect disposers (in reverse order). */
  disposeEffects(): void
}

/** Build a ctx that implements only `get` / `on` / `effect`. */
export function fakeCtx(services: Record<string, unknown> = {}): FakeCtx {
  const listeners = new Map<string, Set<(...args: any[]) => unknown>>()
  const effectDisposers: Array<() => void> = []
  const listenerOptions = new Map<string, Array<{ prepend?: boolean; global?: boolean } | undefined>>()
  let effectCount = 0
  return {
    get(name) {
      return services[name]
    },
    on(event, listener, options) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      // Record registration options: `{prepend:true, global:true}` is the key to "claiming before api/remotes";
      // the fake used to drop the third argument, making this load-bearing convention untestable (G-4)
      listenerOptions.set(event, [...(listenerOptions.get(event) ?? []), options])
      return () => {
        set?.delete(listener)
      }
    },
    effect(callback) {
      effectCount += 1
      const disposer = callback()
      const dispose = () => {
        effectCount = Math.max(0, effectCount - 1)
        if (typeof disposer === 'function') (disposer as () => void)()
      }
      effectDisposers.push(dispose)
      return dispose
    },
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    invoke(event, ...args) {
      const first = [...(listeners.get(event) ?? [])][0]
      return first === undefined ? undefined : first(...args)
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0
    },
    /** Options of each `on()` registration on an event (in registration order). */
    listenerOptions(event) {
      return [...(listenerOptions.get(event) ?? [])]
    },
    effects() {
      return effectCount
    },
    /** Simulate fiber unload: run all effect disposers in reverse order. */
    disposeEffects() {
      const pending = effectDisposers.splice(0, effectDisposers.length)
      for (const dispose of pending.reverse()) dispose()
    },
  }
}

export interface RecordedResponse {
  status: number
  headers: Record<string, string>
  body: string
  headersSent: boolean
  json<T = unknown>(): T
}

/** Build a ServerResponse double that records writes. */
export function fakeResponse(): ServerResponse & RecordedResponse {
  const recorded = {
    status: 0,
    headers: {} as Record<string, string>,
    body: '',
    headersSent: false,
    json<T>() {
      return JSON.parse(recorded.body) as T
    },
  }

  const response = {
    get status() {
      return recorded.status
    },
    get headers() {
      return recorded.headers
    },
    get body() {
      return recorded.body
    },
    get headersSent() {
      return recorded.headersSent
    },
    json<T>() {
      return recorded.json<T>()
    },
    writeHead(status: number, headers?: Record<string, string>) {
      recorded.status = status
      recorded.headers = { ...(headers ?? {}) }
      recorded.headersSent = true
      return response
    },
    end(body?: string) {
      recorded.body = body ?? ''
      recorded.headersSent = true
      return response
    },
  }

  return response as unknown as ServerResponse & RecordedResponse
}

export interface FakeRequestInit {
  method?: string
  url?: string
  headers?: Record<string, string>
  body?: string
}

/** Build an IncomingMessage double readable with `for await`. */
export function fakeRequest(init: FakeRequestInit = {}): IncomingMessage {
  const body = init.body ?? ''
  // Default to a loopback Host: the router's Host fence trusts only loopback by default (blocks DNS rebinding)
  const headers = { host: '127.0.0.1:3081', ...(init.headers ?? {}) }
  const stream = {
    method: init.method ?? 'GET',
    url: init.url ?? '/',
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== '') yield Buffer.from(body, 'utf8')
    },
  }
  return stream as unknown as IncomingMessage
}
