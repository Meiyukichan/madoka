/**
 * Data loading state machine (the pure core behind `useLoad`) plus the single live timer.
 *
 * Four load triggers (raw t §4): mount / key change / manual retry / refresh after a successful write.
 *
 * @module dsh-magica-teamwork/client/model/load
 */

/** State. */
export type LoadState<T> =
  | { status: 'idle' }
  | { status: 'loading'; since: number; value?: T }
  | { status: 'ready'; value: T; at: number }
  | { status: 'error'; message: string; at: number }

/** Action. */
export type LoadAction<T> =
  | { type: 'start'; at: number }
  | { type: 'ok'; value: T; at: number }
  | { type: 'fail'; message: string; at: number }
  | { type: 'reset' }

/** Reducer. */
export function reduceLoad<T>(state: LoadState<T>, action: LoadAction<T>): LoadState<T> {
  switch (action.type) {
    case 'start': {
      // Already loading: keep the original start time (avoids "repeated clicks keep loading forever")
      if (state.status === 'loading') return state
      // Keep the old value while loading: no empty flash during a refresh
      const previous = state.status === 'ready' ? state.value : undefined
      return previous === undefined ? { status: 'loading', since: action.at } : { status: 'loading', since: action.at, value: previous }
    }
    case 'ok':
      return { status: 'ready', value: action.value, at: action.at }
    case 'fail':
      return { status: 'error', message: action.message, at: action.at }
    case 'reset':
      return { status: 'idle' }
    default:
      return state
  }
}

/** Whether the old data can still be shown (no empty flash during a retry). */
export function staleValue<T>(state: LoadState<T>): T | undefined {
  if (state.status === 'ready') return state.value
  if (state.status === 'loading') return state.value
  return undefined
}

/** Whether to show the skeleton (only on the first load). */
export function showsSkeleton<T>(state: LoadState<T>): boolean {
  return state.status === 'loading' && state.since !== undefined
}

/** The single live timer: only one can be running at a time. */
export interface ClientTimer {
  /** Schedule one run (cancels the previous one). */
  schedule: (callback: () => void, delayMs?: number) => void
  /** Cancel. */
  cancel: () => void
  /** Whether one is running. */
  pending: () => boolean
}

/** Create a client-side timer (debounce semantics; the 300 ms from raw u §5). */
export function createClientTimer(defaultDelayMs = 300, inject?: {
  set?: (callback: () => void, delayMs: number) => unknown
  clear?: (handle: unknown) => void
}): ClientTimer {
  let handle: unknown
  let has = false
  const set = inject?.set ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
  const clear = inject?.clear ?? ((target: unknown) => clearTimeout(target as ReturnType<typeof setTimeout>))
  const cancel = (): void => {
    if (!has) return
    has = false
    clear(handle)
    handle = undefined
  }
  return {
    schedule: (callback, delayMs = defaultDelayMs) => {
      cancel()
      has = true
      handle = set(() => {
        has = false
        handle = undefined
        callback()
      }, delayMs)
    },
    cancel,
    pending: () => has,
  }
}
